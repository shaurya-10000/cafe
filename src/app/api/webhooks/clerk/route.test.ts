// @vitest-environment node
/**
 * Clerk webhook route tests.
 *
 * Requests are signed with the real `svix` library and verified by Clerk's
 * real `verifyWebhook`, so signature, timestamp-tolerance and header checks
 * are exercised for real. Only the Supabase RPC is faked.
 *
 * Contract with Clerk/Svix:
 *   2xx -> done (includes duplicate / stale / ignored events)
 *   4xx -> permanently bad request
 *   5xx -> retry
 */
import { NextRequest } from "next/server";
import { Webhook } from "svix";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { rpc, createClient } = vi.hoisted(() => {
  const rpc = vi.fn();
  return { rpc, createClient: vi.fn(() => ({ rpc })) };
});

vi.mock("@supabase/supabase-js", () => ({ createClient }));

const SECRET = `whsec_${Buffer.from("clerk-test-secret-bytes-0123456789").toString("base64")}`;
const ROUTE_URL = "http://localhost/api/webhooks/clerk";

const REQUIRED_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
  CLERK_WEBHOOK_SIGNING_SECRET: SECRET,
} as const;

/* ------------------------------ fixtures ---------------------------------- */

const T0 = 1_700_000_000_000; // ms; fixed so ISO strings are assertable

interface ClerkUserData {
  id?: unknown;
  first_name?: string | null;
  last_name?: string | null;
  email_addresses?: { id: string; email_address: string }[];
  primary_email_address_id?: string | null;
  phone_numbers?: { id: string; phone_number: string }[];
  primary_phone_number_id?: string | null;
  image_url?: string | null;
  username?: string | null;
  updated_at?: unknown;
}

function userData(overrides: ClerkUserData = {}): ClerkUserData {
  return {
    id: "user_123",
    first_name: "Ada",
    last_name: "Lovelace",
    email_addresses: [{ id: "idn_1", email_address: "ada@example.com" }],
    primary_email_address_id: "idn_1",
    phone_numbers: [],
    primary_phone_number_id: null,
    image_url: "https://img.clerk.com/ada.png",
    username: "ada",
    updated_at: T0,
    ...overrides,
  };
}

function envelope(
  type: string,
  data: ClerkUserData = userData(),
  extra: Record<string, unknown> = { timestamp: T0 + 123 },
) {
  return { object: "event", type, data, ...extra };
}

interface SignOpts {
  id?: string | null;
  secret?: string;
  signedAt?: Date;
  /** header names to drop after signing */
  omit?: ("svix-id" | "svix-timestamp" | "svix-signature")[];
}

function signedRequest(body: object | string, opts: SignOpts = {}): NextRequest {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const id = opts.id === undefined ? "msg_test_1" : opts.id;
  const signedAt = opts.signedAt ?? new Date();
  const wh = new Webhook(opts.secret ?? SECRET);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "svix-timestamp": String(Math.floor(signedAt.getTime() / 1000)),
    "svix-signature": wh.sign(id ?? "msg_signed_with_blank_id", signedAt, payload),
  };
  if (id !== null) headers["svix-id"] = id;
  for (const h of opts.omit ?? []) delete headers[h];
  return new NextRequest(ROUTE_URL, { method: "POST", headers, body: payload });
}

/* ------------------------------ loading ----------------------------------- */

let POST: (req: NextRequest) => Promise<Response>;

async function loadRoute() {
  vi.resetModules();
  const mod = await import("./route");
  return mod.POST as (req: NextRequest) => Promise<Response>;
}

function stubAllEnv(overrides: Partial<Record<keyof typeof REQUIRED_ENV, string>> = {}) {
  for (const [k, v] of Object.entries({ ...REQUIRED_ENV, ...overrides })) vi.stubEnv(k, v);
}

beforeAll(async () => {
  stubAllEnv();
  vi.stubEnv("CLERK_WEBHOOK_SECRET", "");
  POST = await loadRoute();
});

afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({
    data: { status: "processed", event_id: "msg_test_1" },
    error: null,
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

function lastRpcArgs() {
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc.mock.calls[0][0]).toBe("process_clerk_webhook");
  return rpc.mock.calls[0][1] as {
    p_event_id: string;
    p_event_type: string;
    p_event_timestamp: string;
    p_user_id: string;
    p_profile: Record<string, unknown> | null;
  };
}

/* -------------------------------------------------------------------------- */

describe("module boot", () => {
  it.each(["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const)(
    "refuses to load without %s",
    async (name) => {
      stubAllEnv({ [name]: "" });
      await expect(loadRoute()).rejects.toThrow(new RegExp(`Missing ${name}`));
      stubAllEnv();
      POST = await loadRoute();
    },
  );

  it("refuses to load without any signing secret", async () => {
    stubAllEnv({ CLERK_WEBHOOK_SIGNING_SECRET: "" });
    vi.stubEnv("CLERK_WEBHOOK_SECRET", "");
    await expect(loadRoute()).rejects.toThrow(/CLERK_WEBHOOK_SIGNING_SECRET/);
    stubAllEnv();
    POST = await loadRoute();
  });
});

describe("authentication", () => {
  it("400s when svix-id is missing", async () => {
    const res = await POST(signedRequest(envelope("user.created"), { id: null }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/missing webhook event id/i);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when svix-id is blank", async () => {
    const req = signedRequest(envelope("user.created"));
    const headers = new Headers(req.headers);
    headers.set("svix-id", "   ");
    const res = await POST(
      new NextRequest(ROUTE_URL, { method: "POST", headers, body: JSON.stringify(envelope("user.created")) }),
    );
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(["svix-timestamp", "svix-signature"] as const)("400s when %s is missing", async (h) => {
    const res = await POST(signedRequest(envelope("user.created"), { omit: [h] }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when signed with the wrong secret", async () => {
    const wrong = `whsec_${Buffer.from("attacker-secret-bytes-000000000000").toString("base64")}`;
    const res = await POST(signedRequest(envelope("user.created"), { secret: wrong }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when the body is altered after signing", async () => {
    const original = JSON.stringify(envelope("user.created"));
    const good = signedRequest(original);
    const res = await POST(
      new NextRequest(ROUTE_URL, {
        method: "POST",
        headers: good.headers,
        body: original.replace("user_123", "user_999"),
      }),
    );
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s when the svix-id is swapped after signing (cannot replay under a new id)", async () => {
    const original = JSON.stringify(envelope("user.created"));
    const good = signedRequest(original, { id: "msg_original" });
    const headers = new Headers(good.headers);
    headers.set("svix-id", "msg_forged");
    const res = await POST(new NextRequest(ROUTE_URL, { method: "POST", headers, body: original }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("400s on a delivery signed more than 5 minutes ago (replay window)", async () => {
    const old = new Date(Date.now() - 10 * 60 * 1000);
    const res = await POST(signedRequest(envelope("user.created"), { signedAt: old }));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not echo verification internals back to the caller", async () => {
    const res = await POST(signedRequest(envelope("user.created"), { secret: SECRET.replace("whsec_", "whsec_AA") }));
    const text = JSON.stringify(await res.json());
    expect(text).toMatch(/Invalid webhook signature/);
    expect(text).not.toContain(SECRET);
  });
});

describe("event routing", () => {
  it.each(["session.created", "email.created", "organization.created", "user.banned"])(
    "acknowledges and ignores %s without touching the DB",
    async (type) => {
      const res = await POST(signedRequest({ object: "event", type, data: { id: "x" }, timestamp: T0 }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, ignored: true, eventType: type });
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it.each(["user.created", "user.updated"] as const)("forwards %s with a profile payload", async (type) => {
    const res = await POST(signedRequest(envelope(type), { id: "msg_abc" }));
    expect(res.status).toBe(200);
    const args = lastRpcArgs();
    expect(args).toMatchObject({
      p_event_id: "msg_abc",
      p_event_type: type,
      p_user_id: "user_123",
    });
    expect(args.p_profile).not.toBeNull();
  });

  it("forwards user.deleted with a null profile", async () => {
    const res = await POST(signedRequest(envelope("user.deleted", { id: "user_123" } as ClerkUserData)));
    expect(res.status).toBe(200);
    const args = lastRpcArgs();
    expect(args.p_event_type).toBe("user.deleted");
    expect(args.p_profile).toBeNull();
  });

  it("uses svix-id as the idempotency key, so a redelivery carries the same id", async () => {
    const body = envelope("user.updated");
    await POST(signedRequest(body, { id: "msg_same" }));
    await POST(signedRequest(body, { id: "msg_same" }));
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[0][1].p_event_id).toBe("msg_same");
    expect(rpc.mock.calls[1][1].p_event_id).toBe("msg_same");
  });
});

describe("profile mapping", () => {
  const profileFor = async (data: ClerkUserData) => {
    rpc.mockClear();
    const res = await POST(signedRequest(envelope("user.updated", data)));
    expect(res.status).toBe(200);
    return lastRpcArgs().p_profile as Record<string, unknown>;
  };

  it("maps the happy path", async () => {
    expect(await profileFor(userData())).toEqual({
      email: "ada@example.com",
      full_name: "Ada Lovelace",
      avatar_url: "https://img.clerk.com/ada.png",
      username: "ada",
      phone: null,
      updated_at: new Date(T0).toISOString(),
    });
  });

  it("NEVER includes a role field (a webhook must not be able to grant admin)", async () => {
    const p = await profileFor(
      userData({ ...({ role: "admin", public_metadata: { role: "admin" } } as object) }),
    );
    expect(p).not.toHaveProperty("role");
    expect(JSON.stringify(p)).not.toContain("admin");
  });

  it("picks the PRIMARY email even when it is not first", async () => {
    const p = await profileFor(
      userData({
        email_addresses: [
          { id: "idn_a", email_address: "old@example.com" },
          { id: "idn_b", email_address: "primary@example.com" },
        ],
        primary_email_address_id: "idn_b",
      }),
    );
    expect(p.email).toBe("primary@example.com");
  });

  it("falls back to the first email when the primary id matches nothing", async () => {
    const p = await profileFor(
      userData({
        email_addresses: [{ id: "idn_a", email_address: "first@example.com" }],
        primary_email_address_id: "idn_missing",
      }),
    );
    expect(p.email).toBe("first@example.com");
  });

  it("picks the primary phone and falls back to the first", async () => {
    const phones = [
      { id: "ph_1", phone_number: "+911111111111" },
      { id: "ph_2", phone_number: "+922222222222" },
    ];
    expect((await profileFor(userData({ phone_numbers: phones, primary_phone_number_id: "ph_2" }))).phone).toBe("+922222222222");
    expect((await profileFor(userData({ phone_numbers: phones, primary_phone_number_id: "nope" }))).phone).toBe("+911111111111");
  });

  it.each([
    ["first only", { first_name: "Ada", last_name: null }, "Ada"],
    ["last only", { first_name: null, last_name: "Lovelace" }, "Lovelace"],
    ["whitespace-only parts are dropped", { first_name: "  ", last_name: "Lovelace" }, "Lovelace"],
    ["email local-part when no name", { first_name: null, last_name: null }, "ada"],
  ])("derives full_name: %s", async (_label, names, expected) => {
    expect((await profileFor(userData(names))).full_name).toBe(expected);
  });

  it('uses the literal "Customer" when there is no name and no email', async () => {
    const p = await profileFor(
      userData({ first_name: null, last_name: null, email_addresses: [], primary_email_address_id: null }),
    );
    expect(p.full_name).toBe("Customer");
    expect(p.email).toBeNull();
  });

  it("sends null (not undefined/empty) for absent avatar and username", async () => {
    const p = await profileFor(userData({ image_url: null, username: null }));
    expect(p.avatar_url).toBeNull();
    expect(p.username).toBeNull();
  });

  it("passes hostile text through as inert data (no transformation, no execution)", async () => {
    const nasty = `Robert'); DROP TABLE profiles;-- <script>alert(1)</script>`;
    const p = await profileFor(userData({ first_name: nasty, last_name: null }));
    expect(p.full_name).toBe(nasty); // parameterised RPC makes this harmless
  });

  it("preserves unicode names", async () => {
    const p = await profileFor(userData({ first_name: "\u015Aaurya", last_name: "\u091A\u0939\u0932" }));
    expect(p.full_name).toBe("\u015Aaurya \u091A\u0939\u0932");
  });
});

describe("event timestamp (drives out-of-order protection in SQL)", () => {
  it("prefers the payload timestamp", async () => {
    await POST(signedRequest(envelope("user.updated", userData(), { timestamp: T0 + 5000 })));
    expect(lastRpcArgs().p_event_timestamp).toBe(new Date(T0 + 5000).toISOString());
  });

  it("falls back to the svix-timestamp header when the payload has none", async () => {
    const signedAt = new Date(1_700_000_500_000);
    // Make "now" match so the 5 min tolerance accepts the old signature.
    vi.useFakeTimers({ now: signedAt, toFake: ["Date"] });
    try {
      await POST(signedRequest(envelope("user.updated", userData(), {}), { signedAt }));
      expect(lastRpcArgs().p_event_timestamp).toBe(signedAt.toISOString());
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("no usable timestamp"),
        expect.objectContaining({ source: "svix-header" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, -5, "abc", null])("ignores an unusable payload timestamp (%s)", async (bad) => {
    const before = Date.now();
    await POST(signedRequest(envelope("user.updated", userData(), { timestamp: bad })));
    const used = Date.parse(lastRpcArgs().p_event_timestamp);
    // fell back to svix header (~now), never to epoch 0 or NaN
    expect(Number.isNaN(used)).toBe(false);
    expect(used).toBeGreaterThan(before - 5000);
  });
});

describe("payload validation", () => {
  it.each([
    ["missing", undefined],
    ["blank", "   "],
    ["empty", ""],
    ["a number", 42],
    ["null", null],
  ])("400s when the user id is %s", async (_l, id) => {
    const res = await POST(signedRequest(envelope("user.updated", userData({ id }))));
    expect(res.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([["garbage string", "not-a-date"], ["undefined", undefined], ["object", {}]])(
    "500s (retryable, no DB write) when updated_at is %s",
    async (_l, updated_at) => {
      const res = await POST(signedRequest(envelope("user.updated", userData({ updated_at }))));
      expect(res.status).toBe(500);
      expect(rpc).not.toHaveBeenCalled();
    },
  );
});

describe("response contract", () => {
  const send = () => POST(signedRequest(envelope("user.updated")));

  it.each(["processed", "duplicate", "stale"])("200s when the DB says %s", async (status) => {
    rpc.mockResolvedValueOnce({ data: { status, event_id: "msg_test_1" }, error: null });
    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, result: { status, event_id: "msg_test_1" } });
  });

  it("500s when the RPC returns an error (Svix will retry)", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "deadlock detected" } });
    const res = await send();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("deadlock");
  });

  it("500s when the RPC throws", async () => {
    rpc.mockRejectedValueOnce(new Error("socket hang up"));
    const res = await send();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Internal server error");
  });

  it("recovers on redelivery after a transient failure", async () => {
    rpc
      .mockResolvedValueOnce({ data: null, error: { message: "transient" } })
      .mockResolvedValueOnce({ data: { status: "processed", event_id: "msg_test_1" }, error: null });
    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(200);
  });

  it("logs failures with event id, type and user id", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await send();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("database transaction failed"),
      expect.objectContaining({ eventId: "msg_test_1", eventType: "user.updated", userId: "user_123" }),
    );
  });
});

describe("older @clerk/backend that strips `timestamp` from the verified event", () => {
  // Some @clerk/backend releases return { type, data, ... } WITHOUT `timestamp`.
  // The route must still order by the (signature-verified) payload timestamp,
  // NOT by the Svix delivery time, which changes on every retry.
  async function loadWithStrippedTimestamp() {
    vi.resetModules();
    vi.doMock("@clerk/nextjs/webhooks", async () => {
      const actual = await vi.importActual<typeof import("@clerk/nextjs/webhooks")>("@clerk/nextjs/webhooks");
      return {
        ...actual,
        verifyWebhook: async (...args: Parameters<typeof actual.verifyWebhook>) => {
          const evt = { ...(await actual.verifyWebhook(...args)) } as Record<string, unknown>;
          delete evt.timestamp;
          return evt;
        },
      };
    });
    stubAllEnv();
    return (await import("./route")).POST as (req: NextRequest) => Promise<Response>;
  }

  async function restore() {
    vi.doUnmock("@clerk/nextjs/webhooks");
    stubAllEnv();
    POST = await loadRoute();
  }

  it("still uses the payload timestamp, not the delivery time", async () => {
    try {
      const post = await loadWithStrippedTimestamp();
      const res = await post(signedRequest(envelope("user.updated", userData(), { timestamp: T0 + 5000 })));
      expect(res.status).toBe(200);
      expect(lastRpcArgs().p_event_timestamp).toBe(new Date(T0 + 5000).toISOString());
    } finally {
      await restore();
    }
  });

  it("a retried (later-signed) delivery of the same event keeps the SAME ordering timestamp", async () => {
    try {
      const post = await loadWithStrippedTimestamp();
      const body = envelope("user.updated", userData(), { timestamp: T0 + 9000 });
      await post(signedRequest(body, { id: "msg_retry", signedAt: new Date(Date.now() - 120_000) }));
      await post(signedRequest(body, { id: "msg_retry", signedAt: new Date() }));
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(rpc.mock.calls[0][1].p_event_timestamp).toBe(rpc.mock.calls[1][1].p_event_timestamp);
      expect(rpc.mock.calls[1][1].p_event_timestamp).toBe(new Date(T0 + 9000).toISOString());
    } finally {
      await restore();
    }
  });

  it("falls back to the svix header only when the raw payload has no timestamp either", async () => {
    try {
      const post = await loadWithStrippedTimestamp();
      const before = Date.now();
      await post(signedRequest(envelope("user.updated", userData(), {})));
      const used = Date.parse(lastRpcArgs().p_event_timestamp);
      expect(used).toBeGreaterThan(before - 5000);
    } finally {
      await restore();
    }
  });
});
