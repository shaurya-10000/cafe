// @vitest-environment node
/**
 * Stripe webhook route: security + delivery-semantics tests.
 *
 * Signatures are REAL: events are signed with Stripe's own
 * `generateTestHeaderString`, so `constructEvent` runs un-mocked. Only the
 * Supabase RPC boundary is faked. That means these tests prove the route
 * rejects forged / tampered / stale / re-formatted payloads, not merely that
 * a mock was called.
 *
 * What the route promises Stripe:
 *   2xx  -> "stop retrying" (processed / ignored / duplicate / deferred)
 *   4xx  -> "this request is bad" (bad or missing signature)
 *   5xx  -> "retry me" (DB error, empty result, status === "failed")
 */
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { rpc, createClient } = vi.hoisted(() => {
  const rpc = vi.fn();
  return { rpc, createClient: vi.fn(() => ({ rpc })) };
});

vi.mock("@supabase/supabase-js", () => ({ createClient }));

const WEBHOOK_SECRET = "whsec_test_secret_for_unit_tests_only";
const ROUTE_URL = "http://localhost/api/webhooks/stripe";

const REQUIRED_ENV = {
  STRIPE_SECRET_KEY: "sk_test_dummy",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
} as const;

const HANDLED_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
  "charge.refund.updated",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.closed",
] as const;

const UNHANDLED_TYPES = [
  "customer.created",
  "payment_intent.succeeded",
  "invoice.paid",
  "charge.dispute.updated",
  "totally.unknown.event",
] as const;

// Only used to call the pure `webhooks.generateTestHeaderString` helper.
const signer = new Stripe("sk_test_signer_only");

let counter = 0;
function makeEvent(type: string, objectOverrides: Record<string, unknown> = {}) {
  counter += 1;
  return {
    id: `evt_test_${counter}_${Math.random().toString(36).slice(2, 10)}`,
    object: "event",
    api_version: "2024-12-18.acacia",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: { object: { id: `obj_${counter}`, ...objectOverrides } },
  };
}

interface SignOptions {
  secret?: string;
  /** Unix seconds. Defaults to "now". */
  timestamp?: number;
}

function signHeader(payload: string, opts: SignOptions = {}): string {
  return signer.webhooks.generateTestHeaderString({
    payload,
    secret: opts.secret ?? WEBHOOK_SECRET,
    timestamp: opts.timestamp,
  });
}

function postRaw(payload: string, headers: Record<string, string>): Request {
  return new Request(ROUTE_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: payload,
  });
}

function signedRequest(payload: string, opts: SignOptions = {}): Request {
  return postRaw(payload, { "stripe-signature": signHeader(payload, opts) });
}

let POST: (req: Request) => Promise<Response>;

async function loadRoute(): Promise<(req: Request) => Promise<Response>> {
  vi.resetModules();
  const mod = await import("./route");
  return mod.POST as (req: Request) => Promise<Response>;
}

function stubAllEnv(overrides: Partial<Record<keyof typeof REQUIRED_ENV, string>> = {}) {
  for (const [key, value] of Object.entries({ ...REQUIRED_ENV, ...overrides })) {
    vi.stubEnv(key, value);
  }
}

beforeAll(async () => {
  stubAllEnv();
  POST = await loadRoute();
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({
    data: { status: "processed", event_id: "evt_default" },
    error: null,
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

/* -------------------------------------------------------------------------- */
/* Module boot                                                                */
/* -------------------------------------------------------------------------- */

describe("module boot (fail fast on misconfiguration)", () => {
  it.each(Object.keys(REQUIRED_ENV) as (keyof typeof REQUIRED_ENV)[])(
    "refuses to load when %s is missing",
    async (name) => {
      stubAllEnv({ [name]: "" });
      await expect(loadRoute()).rejects.toThrow(new RegExp(`Missing ${name}`));
      // restore the good module for the remaining suites
      stubAllEnv();
      POST = await loadRoute();
    },
  );

  it("builds the Supabase client with the service-role key and no session persistence", async () => {
    stubAllEnv();
    createClient.mockClear();
    POST = await loadRoute();
    expect(createClient).toHaveBeenCalledWith(
      REQUIRED_ENV.NEXT_PUBLIC_SUPABASE_URL,
      REQUIRED_ENV.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Authentication: the signature is the only thing standing between the       */
/* internet and a service-role write path, so attack it from every side.      */
/* -------------------------------------------------------------------------- */

describe("signature verification", () => {
  const payload = () => JSON.stringify(makeEvent("checkout.session.completed"));

  it("400s when the stripe-signature header is missing", async () => {
    const res = await POST(postRaw(payload(), {}));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/missing stripe-signature/i);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s on an empty stripe-signature header", async () => {
    const res = await POST(postRaw(payload(), { "stripe-signature": "" }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s on a garbage stripe-signature header", async () => {
    const res = await POST(postRaw(payload(), { "stripe-signature": "not-a-signature" }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when signed with the wrong secret", async () => {
    const res = await POST(signedRequest(payload(), { secret: "whsec_attacker_guess" }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when the body is tampered with after signing", async () => {
    const original = payload();
    const header = signHeader(original);
    const tampered = original.replace('"livemode":false', '"livemode":true');
    expect(tampered).not.toBe(original);

    const res = await POST(postRaw(tampered, { "stripe-signature": header }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when the JSON is semantically identical but byte-different (raw body must be used)", async () => {
    // If someone "helpfully" switched to req.json() + JSON.stringify, this
    // is the regression that would slip through code review but fail Stripe.
    const original = payload();
    const header = signHeader(original);
    const reformatted = JSON.stringify(JSON.parse(original), null, 2);

    const res = await POST(postRaw(reformatted, { "stripe-signature": header }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s on a replayed request whose timestamp is outside the 5 minute tolerance", async () => {
    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    const res = await POST(signedRequest(payload(), { timestamp: tenMinutesAgo }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("accepts a timestamp comfortably inside the tolerance window", async () => {
    const oneMinuteAgo = Math.floor(Date.now() / 1000) - 60;
    const res = await POST(signedRequest(payload(), { timestamp: oneMinuteAgo }));
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("accepts a header carrying several v1 signatures when one is valid (secret rotation)", async () => {
    const body = payload();
    const ts = Math.floor(Date.now() / 1000);
    const bogus = signHeader(body, { secret: "whsec_retired_secret", timestamp: ts });
    const valid = signHeader(body, { secret: WEBHOOK_SECRET, timestamp: ts });
    const validV1 = valid.split(",").find((p) => p.startsWith("v1="));
    expect(validV1).toBeDefined();

    const res = await POST(postRaw(body, { "stripe-signature": `${bogus},${validV1}` }));
    expect(res.status).toBe(200);
  });

  it("400s on a correctly signed body that is not JSON", async () => {
    const res = await POST(signedRequest("this is not json"));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s on a correctly signed empty body", async () => {
    const res = await POST(signedRequest(""));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not leak the signing secret in the error response", async () => {
    const res = await POST(signedRequest(payload(), { secret: "whsec_attacker_guess" }));
    expect(JSON.stringify(await res.json())).not.toContain(WEBHOOK_SECRET);
  });

  it("returns a fixed, generic error body (no SDK internals echoed to the caller)", async () => {
    const res = await POST(signedRequest(payload(), { secret: "whsec_attacker_guess" }));
    expect(await res.json()).toEqual({ error: "Invalid signature" });
  });
});

/* -------------------------------------------------------------------------- */
/* Event routing                                                              */
/* -------------------------------------------------------------------------- */

describe("event routing", () => {
  it.each(HANDLED_TYPES)("forwards %s to process_stripe_event unchanged", async (type) => {
    const event = makeEvent(type);
    const res = await POST(signedRequest(JSON.stringify(event)));

    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("process_stripe_event", {
      p_event: expect.objectContaining({ id: event.id, type, created: event.created }),
    });
    // The DB function validates data.object, so it must survive the round trip.
    const sent = rpc.mock.calls[0][1].p_event;
    expect(sent.data.object).toEqual(event.data.object);
  });

  it.each(UNHANDLED_TYPES)("acknowledges but ignores %s (no DB call, no retry)", async (type) => {
    const res = await POST(signedRequest(JSON.stringify(makeEvent(type))));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      received: true,
      status: "ignored",
      detail: "unhandled_event_type",
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("never forwards an unsigned event type that merely looks handled", async () => {
    const event = makeEvent("checkout.session.completed");
    const res = await POST(postRaw(JSON.stringify(event), { "stripe-signature": "t=1,v1=deadbeef" }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Delivery semantics: which outcomes make Stripe retry                       */
/* -------------------------------------------------------------------------- */

describe("response contract (what makes Stripe retry)", () => {
  const send = () => POST(signedRequest(JSON.stringify(makeEvent("checkout.session.completed"))));

  it.each(["processed", "ignored", "duplicate", "deferred"] as const)(
    "returns 200 for DB status %s",
    async (status) => {
      rpc.mockResolvedValueOnce({ data: { status, event_id: "evt_x", detail: "d" }, error: null });
      const res = await send();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ received: true, status, detail: "d" });
    },
  );

  it("sets detail to null when the DB gives none", async () => {
    rpc.mockResolvedValueOnce({ data: { status: "processed", event_id: "evt_x" }, error: null });
    expect((await (await send()).json()).detail).toBeNull();
  });

  it("returns 500 when the DB reports status=failed, so Stripe retries", async () => {
    rpc.mockResolvedValueOnce({
      data: { status: "failed", event_id: "evt_x", error: "order not found" },
      error: null,
    });
    const res = await send();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ received: false });
  });

  it("returns 500 when the RPC itself errors", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "connection reset" } });
    const res = await send();
    expect(res.status).toBe(500);
  });

  it("does not leak internal DB error text to the caller", async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: { message: 'relation "public.stripe_events" does not exist' },
    });
    const body = JSON.stringify(await (await send()).json());
    expect(body).not.toContain("stripe_events");
    expect(body).toMatch(/Webhook processing failed/);
  });

  it("returns 500 when the RPC returns no data and no error", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: null });
    const res = await send();
    expect(res.status).toBe(500);
  });

  it("logs failures with the event id so they can be traced", async () => {
    const event = makeEvent("charge.refunded");
    rpc.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await POST(signedRequest(JSON.stringify(event)));
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("process_stripe_event RPC failed"),
      expect.objectContaining({ eventId: event.id, eventType: "charge.refunded" }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Idempotency / retry storms                                                 */
/* -------------------------------------------------------------------------- */

describe("retries and duplicates", () => {
  it("returns 200 on every delivery of the same event when the DB dedupes", async () => {
    const payload = JSON.stringify(makeEvent("checkout.session.completed"));
    rpc
      .mockResolvedValueOnce({ data: { status: "processed", event_id: "e" }, error: null })
      .mockResolvedValue({
        data: { status: "duplicate", event_id: "e", previous_status: "processed" },
        error: null,
      });

    const responses = await Promise.all(
      Array.from({ length: 6 }, () => POST(signedRequest(payload))),
    );

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(rpc).toHaveBeenCalledTimes(6);
    const ids = new Set(rpc.mock.calls.map((c) => c[1].p_event.id));
    expect(ids.size).toBe(1); // same event id every time -> DB can dedupe on it
  });

  it("recovers: a 500 followed by a retry of the same event succeeds", async () => {
    const payload = JSON.stringify(makeEvent("charge.refunded"));
    rpc
      .mockResolvedValueOnce({ data: null, error: { message: "transient" } })
      .mockResolvedValueOnce({ data: { status: "processed", event_id: "e" }, error: null });

    expect((await POST(signedRequest(payload))).status).toBe(500);
    expect((await POST(signedRequest(payload))).status).toBe(200);
  });

  it("returns a controlled 500 when the RPC rejects outright", async () => {
    rpc.mockRejectedValueOnce(new Error("socket hang up"));
    const res = await POST(signedRequest(JSON.stringify(makeEvent("checkout.session.completed"))));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Webhook processing failed");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("RPC threw"),
      expect.objectContaining({ eventType: "checkout.session.completed" }),
    );
  });
});
