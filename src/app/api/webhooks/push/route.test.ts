// @vitest-environment node
/**
 * Push webhook route tests (Supabase Database Webhook -> Web Push).
 *
 * Faked: the Supabase query builder (table-aware, records every call) and
 * `web-push`. Everything else (secret comparison, validation, mute logic,
 * dead-subscription pruning, delivery logging) is the real route code.
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/* --------------------------- hoisted fakes -------------------------------- */

const h = vi.hoisted(() => {
  type Res = { data?: unknown; error?: { message: string } | null };
  const state = {
    settings: { data: null, error: null } as Res,
    subs: { data: [], error: null } as Res,
    logInsert: { error: null } as Res,
    cleanup: { error: null } as Res,
  };
  const calls = {
    settingsEq: [] as [string, unknown][],
    subsEq: [] as [string, unknown][],
    logInserts: [] as unknown[],
    deletes: [] as { column: string; values: unknown[] }[],
  };
  const from = vi.fn((table: string) => {
    switch (table) {
      case "notification_settings":
        return {
          select: () => ({
            eq: (c: string, v: unknown) => {
              calls.settingsEq.push([c, v]);
              return { maybeSingle: async () => state.settings };
            },
          }),
        };
      case "push_subscriptions":
        return {
          select: () => ({
            eq: async (c: string, v: unknown) => {
              calls.subsEq.push([c, v]);
              return state.subs;
            },
          }),
          delete: () => ({
            in: async (column: string, values: unknown[]) => {
              calls.deletes.push({ column, values });
              return state.cleanup;
            },
          }),
        };
      case "push_delivery_log":
        return {
          insert: async (rows: unknown) => {
            calls.logInserts.push(rows);
            return state.logInsert;
          },
        };
      default:
        throw new Error(`unexpected table: ${table}`);
    }
  });
  return {
    state,
    calls,
    from,
    createClient: vi.fn(() => ({ from })),
    sendNotification: vi.fn(),
    setVapidDetails: vi.fn(),
  };
});

vi.mock("@supabase/supabase-js", () => ({ createClient: h.createClient }));
vi.mock("web-push", () => ({
  default: { setVapidDetails: h.setVapidDetails, sendNotification: h.sendNotification },
}));

/* ------------------------------ fixtures ---------------------------------- */

const SECRET = "push-webhook-secret-for-tests";
const URL_ = "http://localhost/api/webhooks/push";

const REQUIRED_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
  VAPID_SUBJECT: "mailto:test@example.com",
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: "BPublicKeyForTests",
  VAPID_PRIVATE_KEY: "PrivateKeyForTests",
  PUSH_WEBHOOK_SECRET: SECRET,
} as const;

const record = (over: Record<string, unknown> = {}) => ({
  id: "notif_1",
  user_id: "user_1",
  title: "Order ready",
  message: "Your order is ready for pickup",
  type: "order_status",
  order_id: "order_9",
  ...over,
});

const insertPayload = (rec: unknown = record()) => ({ type: "INSERT", table: "notifications", record: rec });

const sub = (n: number, endpoint?: string) => ({
  id: `sub_${n}`,
  endpoint: endpoint ?? `https://fcm.googleapis.com/fcm/send/token-${n}`,
  p256dh: `p256dh-${n}`,
  auth: `auth-${n}`,
});

function request(body: unknown, headers: Record<string, string> = { "x-webhook-secret": SECRET }) {
  return new NextRequest(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

let POST: (req: NextRequest) => Promise<Response>;

async function loadRoute() {
  vi.resetModules();
  return (await import("./route")).POST as (req: NextRequest) => Promise<Response>;
}

function stubAllEnv(over: Partial<Record<keyof typeof REQUIRED_ENV, string>> = {}) {
  for (const [k, v] of Object.entries({ ...REQUIRED_ENV, ...over })) vi.stubEnv(k, v);
}

beforeAll(async () => {
  stubAllEnv();
  POST = await loadRoute();
});
afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  h.state.settings = { data: null, error: null };
  h.state.subs = { data: [sub(1)], error: null };
  h.state.logInsert = { error: null };
  h.state.cleanup = { error: null };
  h.calls.settingsEq.length = 0;
  h.calls.subsEq.length = 0;
  h.calls.logInserts.length = 0;
  h.calls.deletes.length = 0;
  h.sendNotification.mockReset();
  h.sendNotification.mockResolvedValue({ statusCode: 201 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

/* -------------------------------------------------------------------------- */

describe("module boot", () => {
  it.each(Object.keys(REQUIRED_ENV) as (keyof typeof REQUIRED_ENV)[])(
    "refuses to load without %s",
    async (name) => {
      stubAllEnv({ [name]: "" });
      await expect(loadRoute()).rejects.toThrow(new RegExp(`Missing ${name}`));
      stubAllEnv();
      POST = await loadRoute();
    },
  );

  it("configures VAPID with the env values", async () => {
    stubAllEnv();
    h.setVapidDetails.mockClear();
    POST = await loadRoute();
    expect(h.setVapidDetails).toHaveBeenCalledWith(
      REQUIRED_ENV.VAPID_SUBJECT,
      REQUIRED_ENV.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
      REQUIRED_ENV.VAPID_PRIVATE_KEY,
    );
  });
});

describe("authentication (x-webhook-secret)", () => {
  it.each([
    ["missing header", {}],
    ["empty header", { "x-webhook-secret": "" }],
    ["wrong secret", { "x-webhook-secret": "nope" }],
    ["different case", { "x-webhook-secret": SECRET.toUpperCase() }],
    ["strict prefix of the secret", { "x-webhook-secret": SECRET.slice(0, -1) }],
    ["secret with extra suffix", { "x-webhook-secret": `${SECRET}x` }],
    ["very long header", { "x-webhook-secret": "a".repeat(8000) }],
    ["secret in the wrong header", { authorization: SECRET }],
  ])("401s on %s and does no work", async (_label, headers) => {
    const res = await POST(request(insertPayload(), headers as Record<string, string>));
    expect(res.status).toBe(401);
    expect(h.from).not.toHaveBeenCalled();
    expect(h.sendNotification).not.toHaveBeenCalled();
  });

  it("checks the secret BEFORE parsing the body (garbage + bad secret is 401, not 400)", async () => {
    const res = await POST(request("{{{ not json", { "x-webhook-secret": "wrong" }));
    expect(res.status).toBe(401);
  });

  it("accepts the right secret", async () => {
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(200);
  });
});

describe("request validation", () => {
  it("400s on invalid JSON", async () => {
    const res = await POST(request("{{{ not json"));
    expect(res.status).toBe(400);
    expect(h.sendNotification).not.toHaveBeenCalled();
  });

  it.each(["UPDATE", "DELETE", "TRUNCATE", "insert", ""])(
    "skips event type %p (only INSERT sends a push)",
    async (type) => {
      const res = await POST(request({ type, table: "notifications", record: record() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ skipped: "not_insert" });
      expect(h.from).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["no record", undefined],
    ["null record", null],
    ["string record", "hi"],
    ["array record", []],
    ["missing id", record({ id: undefined })],
    ["numeric id", record({ id: 5 })],
    ["missing user_id", record({ user_id: undefined })],
    ["blank user_id", record({ user_id: "   " })],
    ["missing title", record({ title: undefined })],
    ["missing message", record({ message: undefined })],
    ["numeric type", record({ type: 3 })],
  ])("400s on a malformed record: %s", async (_l, rec) => {
    const res = await POST(request({ type: "INSERT", table: "notifications", record: rec }));
    expect(res.status).toBe(400);
    expect(h.from).not.toHaveBeenCalled();
    expect(h.sendNotification).not.toHaveBeenCalled();
  });

  it.each(["42", "[]", '"str"', "true"])("does not crash on valid-but-non-object JSON %s", async (raw) => {
    const res = await POST(request(raw));
    expect(res.status).toBeLessThan(500);
    expect(h.sendNotification).not.toHaveBeenCalled();
  });

  // Regression: `null` is valid JSON, and `body.type` on null used to throw a
  // TypeError that escaped the handler as an unhandled error.
  it("does not crash on the JSON literal null", async () => {
    const outcome = await POST(request("null")).then(
      (r) => r.status,
      () => "threw" as const,
    );
    expect(outcome).toBe(400);
  });
});

describe("mute handling", () => {
  it("looks up settings for the notification's user, not anyone else", async () => {
    await POST(request(insertPayload(record({ user_id: "user_42" }))));
    expect(h.calls.settingsEq).toEqual([["user_id", "user_42"]]);
    expect(h.calls.subsEq).toEqual([["user_id", "user_42"]]);
  });

  it("skips and logs when the user muted everything", async () => {
    h.state.settings = { data: { muted: true, muted_types: [] }, error: null };
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ skipped: "muted" });
    expect(h.sendNotification).not.toHaveBeenCalled();
    expect(h.calls.logInserts).toEqual([
      { notification_id: "notif_1", user_id: "user_1", status: "skipped_muted", error_detail: "muted_all" },
    ]);
  });

  it("skips and logs when this notification type is muted", async () => {
    h.state.settings = { data: { muted: false, muted_types: ["order_status", "booking_status"] }, error: null };
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ skipped: "type_muted" });
    expect(h.sendNotification).not.toHaveBeenCalled();
    expect(h.calls.logInserts[0]).toMatchObject({ status: "skipped_muted", error_detail: "muted_type:order_status" });
  });

  it("still sends when a DIFFERENT type is muted", async () => {
    h.state.settings = { data: { muted: false, muted_types: ["booking_status"] }, error: null };
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ sent: 1 });
  });

  it("still sends when the user has no settings row", async () => {
    h.state.settings = { data: null, error: null };
    expect(await (await POST(request(insertPayload()))).json()).toEqual({ sent: 1 });
  });

  it("tolerates muted_types being null", async () => {
    h.state.settings = { data: { muted: false, muted_types: null }, error: null };
    expect(await (await POST(request(insertPayload()))).json()).toEqual({ sent: 1 });
  });

  // Mute preferences are a user's explicit choice, so they fail CLOSED: if we
  // cannot read them we must not push (and we answer 500 so it is visible).
  it("fails closed when the settings query errors (never bypasses a mute)", async () => {
    h.state.settings = { data: null, error: { message: "db down" } };
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(500);
    expect(h.sendNotification).not.toHaveBeenCalled();
    expect(h.calls.subsEq).toEqual([]);
    expect(console.error).toHaveBeenCalled();
  });
});

describe("subscriptions", () => {
  it("500s (retryable) when subscriptions cannot be loaded", async () => {
    h.state.subs = { data: null, error: { message: "timeout" } };
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(500);
    expect(h.sendNotification).not.toHaveBeenCalled();
  });

  it.each([["empty array", []], ["null", null]])("skips and logs when subscriptions are %s", async (_l, data) => {
    h.state.subs = { data, error: null };
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ skipped: "no subscriptions" });
    expect(h.calls.logInserts).toEqual([
      { notification_id: "notif_1", user_id: "user_1", status: "skipped_no_subscription" },
    ]);
  });
});

describe("delivery", () => {
  it("sends one push per subscription with the right keys and options", async () => {
    h.state.subs = { data: [sub(1), sub(2), sub(3)], error: null };
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ sent: 3 });
    expect(h.sendNotification).toHaveBeenCalledTimes(3);

    const [subscription, , options] = h.sendNotification.mock.calls[1];
    expect(subscription).toEqual({
      endpoint: sub(2).endpoint,
      keys: { p256dh: "p256dh-2", auth: "auth-2" },
    });
    expect(options).toEqual({ TTL: 3600, urgency: "high", timeout: 10_000 });
  });

  it("sends a JSON payload with the fields the service worker needs", async () => {
    await POST(request(insertPayload()));
    const payload = JSON.parse(h.sendNotification.mock.calls[0][1]);
    expect(payload).toEqual({
      notificationId: "notif_1",
      title: "Order ready",
      body: "Your order is ready for pickup",
      url: "/customer?tab=active",
      type: "order_status",
      orderId: "order_9",
    });
  });

  it("sends orderId: null when the notification has no order", async () => {
    await POST(request(insertPayload(record({ order_id: undefined }))));
    expect(JSON.parse(h.sendNotification.mock.calls[0][1]).orderId).toBeNull();
  });

  it.each([
    ["review_prompt", "/customer?tab=active"],
    ["order_status", "/customer?tab=active"],
    ["order_placed", "/customer?tab=active"],
    ["payment_status", "/customer?tab=active"],
    ["payment_failed", "/customer?tab=active"],
    ["new_order", "/admin?tab=orders"],
    ["refund_required", "/admin?tab=orders"],
    ["payment_dispute", "/admin?tab=orders"],
    ["new_booking", "/admin?tab=reservations"],
    ["booking_status", "/customer?tab=bookings"],
    ["booking_reminder", "/customer?tab=bookings"],
    ["something_new", "/"],
  ])("deep-links %s to %s", async (type, url) => {
    await POST(request(insertPayload(record({ type }))));
    expect(JSON.parse(h.sendNotification.mock.calls[0][1]).url).toBe(url);
  });

  it("never lets notification text change the destination URL", async () => {
    await POST(request(insertPayload(record({ type: "order_status", message: "//evil.example/phish" }))));
    expect(JSON.parse(h.sendNotification.mock.calls[0][1]).url).toBe("/customer?tab=active");
  });

  it("writes one 'sent' log row per success, including the http status", async () => {
    h.state.subs = { data: [sub(1), sub(2)], error: null };
    h.sendNotification.mockResolvedValueOnce({ statusCode: 201 }).mockResolvedValueOnce({ statusCode: 202 });
    await POST(request(insertPayload()));
    expect(h.calls.logInserts).toEqual([
      [
        { notification_id: "notif_1", user_id: "user_1", endpoint: sub(1).endpoint, status: "sent", http_status: 201 },
        { notification_id: "notif_1", user_id: "user_1", endpoint: sub(2).endpoint, status: "sent", http_status: 202 },
      ],
    ]);
    expect(h.calls.deletes).toEqual([]);
  });
});

describe("failure handling and dead-subscription pruning", () => {
  const fail = (statusCode?: number, body?: string) =>
    Object.assign(new Error("push failed"), { statusCode, body });

  it.each([404, 410])("deletes the subscription on HTTP %i", async (code) => {
    h.sendNotification.mockRejectedValueOnce(fail(code, "gone"));
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ sent: 0 });
    expect(h.calls.deletes).toEqual([{ column: "endpoint", values: [sub(1).endpoint] }]);
    expect(h.calls.logInserts[0]).toEqual([
      expect.objectContaining({ status: "failed", http_status: code, error_detail: `HTTP ${code}: gone` }),
    ]);
  });

  it.each([400, 401, 403, 413, 429, 500, 502, 503])(
    "keeps a non-WNS subscription on HTTP %i (could be transient or our fault)",
    async (code) => {
      h.sendNotification.mockRejectedValueOnce(fail(code));
      await POST(request(insertPayload()));
      expect(h.calls.deletes).toEqual([]);
    },
  );

  it("deletes a Windows (WNS) subscription on 401", async () => {
    const wns = "https://db5p.notify.windows.com/w/?token=abc";
    h.state.subs = { data: [sub(1, wns)], error: null };
    h.sendNotification.mockRejectedValueOnce(fail(401));
    await POST(request(insertPayload()));
    expect(h.calls.deletes).toEqual([{ column: "endpoint", values: [wns] }]);
  });

  it("does not treat a lookalike host as WNS", async () => {
    const fake = "https://evil.com/?x=.notify.windows.com";
    const fake2 = "https://notify.windows.com.evil.com/w";
    h.state.subs = { data: [sub(1, fake), sub(2, fake2)], error: null };
    h.sendNotification.mockRejectedValue(fail(401));
    await POST(request(insertPayload()));
    expect(h.calls.deletes).toEqual([]);
  });

  it("does not delete anything for a malformed endpoint on 401", async () => {
    h.state.subs = { data: [sub(1, "not a url")], error: null };
    h.sendNotification.mockRejectedValueOnce(fail(401));
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(200);
    expect(h.calls.deletes).toEqual([]);
  });

  it("isolates failures: one dead + one live subscription still reports sent: 1", async () => {
    h.state.subs = { data: [sub(1), sub(2), sub(3)], error: null };
    h.sendNotification
      .mockResolvedValueOnce({ statusCode: 201 })
      .mockRejectedValueOnce(fail(410, "expired"))
      .mockResolvedValueOnce({ statusCode: 201 });
    const res = await POST(request(insertPayload()));
    expect(await res.json()).toEqual({ sent: 2 });
    expect(h.calls.deletes).toEqual([{ column: "endpoint", values: [sub(2).endpoint] }]);
    const rows = h.calls.logInserts[0] as { status: string }[];
    expect(rows.map((r) => r.status)).toEqual(["sent", "failed", "sent"]);
  });

  it("batches all dead endpoints into a single delete", async () => {
    h.state.subs = { data: [sub(1), sub(2)], error: null };
    h.sendNotification.mockRejectedValue(fail(410));
    await POST(request(insertPayload()));
    expect(h.calls.deletes).toHaveLength(1);
    expect(h.calls.deletes[0].values).toEqual([sub(1).endpoint, sub(2).endpoint]);
  });

  it("logs a network error (no status code) as failed/unknown and keeps the subscription", async () => {
    h.sendNotification.mockRejectedValueOnce(new Error("ETIMEDOUT"));
    await POST(request(insertPayload()));
    const [row] = h.calls.logInserts[0] as { status: string; http_status: unknown; error_detail: string }[];
    expect(row.status).toBe("failed");
    expect(row.http_status).toBeNull();
    expect(row.error_detail).toMatch(/^HTTP unknown: /);
    expect(h.calls.deletes).toEqual([]);
  });

  it("caps error_detail at 500 characters", async () => {
    h.sendNotification.mockRejectedValueOnce(fail(500, "x".repeat(5000)));
    await POST(request(insertPayload()));
    const [row] = h.calls.logInserts[0] as { error_detail: string }[];
    expect(row.error_detail.length).toBe(500);
  });

  it("survives a rejection that is not an Error (string / undefined)", async () => {
    h.state.subs = { data: [sub(1), sub(2)], error: null };
    h.sendNotification.mockRejectedValueOnce("boom").mockRejectedValueOnce(undefined);
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 0 });
  });

  it("still answers 200 when the delivery log insert fails", async () => {
    h.state.logInsert = { error: { message: "log table locked" } };
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 1 });
    expect(console.error).toHaveBeenCalled();
  });

  it("still answers 200 when dead-subscription cleanup fails", async () => {
    h.sendNotification.mockRejectedValueOnce(fail(410));
    h.state.cleanup = { error: { message: "rls" } };
    const res = await POST(request(insertPayload()));
    expect(res.status).toBe(200);
    expect(console.error).toHaveBeenCalled();
  });
});

describe("abuse resistance", () => {
  it("handles a large number of subscriptions without sending to the wrong user", async () => {
    h.state.subs = { data: Array.from({ length: 200 }, (_, i) => sub(i)), error: null };
    const res = await POST(request(insertPayload(record({ user_id: "user_7" }))));
    expect(await res.json()).toEqual({ sent: 200 });
    expect(h.calls.subsEq).toEqual([["user_id", "user_7"]]);
  });

  it("passes huge notification text through to JSON safely (no throw)", async () => {
    const big = "\u00e9".repeat(100_000);
    const res = await POST(request(insertPayload(record({ message: big }))));
    expect(res.status).toBe(200);
    expect(JSON.parse(h.sendNotification.mock.calls[0][1]).body).toBe(big);
  });
});
