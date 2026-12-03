// @vitest-environment node
/**
 * DB-level webhook tests: the SQL functions the routes delegate to.
 *
 * The route tests prove the HTTP edge is airtight. These prove the part that
 * actually guarantees correctness: dedup, out-of-order protection, role
 * preservation and privilege lockdown, against a REAL Postgres.
 *
 * OPT-IN. Skipped unless these are set (use a DISPOSABLE Supabase project
 * that has had sql.sql applied, never production):
 *
 *   SUPABASE_TEST_URL=https://xxxx.supabase.co
 *   SUPABASE_TEST_SERVICE_ROLE_KEY=...
 *   SUPABASE_TEST_ANON_KEY=...          (optional; enables the lockdown tests)
 *
 * PowerShell:
 *   $env:SUPABASE_TEST_URL="https://xxxx.supabase.co"
 *   $env:SUPABASE_TEST_SERVICE_ROLE_KEY="..."
 *   $env:SUPABASE_TEST_ANON_KEY="..."
 *   npx vitest run webhooks.db.integration
 *
 * Every row created here uses a random run id and is deleted in afterAll.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const URL_ = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const ENABLED = Boolean(URL_ && SERVICE_KEY);

const run = Math.random().toString(36).slice(2, 10);
const userIds: string[] = [];
const clerkEventIds: string[] = [];
const stripeEventIds: string[] = [];

let admin: SupabaseClient;
let anon: SupabaseClient | null = null;

const T = Date.UTC(2026, 0, 1, 12, 0, 0);
const iso = (offsetMs = 0) => new Date(T + offsetMs).toISOString();

function newUser(label: string) {
  const id = `user_test_${run}_${label}`;
  userIds.push(id);
  return id;
}

let evCounter = 0;
function clerkEventId(suffix?: string) {
  evCounter += 1;
  const id = `msg_${run}_${suffix ?? evCounter.toString().padStart(4, "0")}`;
  clerkEventIds.push(id);
  return id;
}

function stripeEventId() {
  evCounter += 1;
  const id = `evt_test_${run}_${evCounter}`;
  stripeEventIds.push(id);
  return id;
}

const profile = (over: Record<string, unknown> = {}) => ({
  email: "ada@example.com",
  full_name: "Ada Lovelace",
  avatar_url: null,
  username: null,
  phone: null,
  ...over,
});

async function clerk(args: {
  eventId?: string;
  type?: string;
  ts: string;
  userId: string;
  profile?: Record<string, unknown> | null;
}) {
  return admin.rpc("process_clerk_webhook", {
    p_event_id: args.eventId ?? clerkEventId(),
    p_event_type: args.type ?? "user.updated",
    p_event_timestamp: args.ts,
    p_user_id: args.userId,
    p_profile: args.profile === undefined ? profile() : args.profile,
  });
}

async function getProfile(id: string) {
  const { data, error } = await admin.from("profiles").select("*").eq("id", id).maybeSingle();
  expect(error).toBeNull();
  return data as Record<string, unknown> | null;
}

describe.skipIf(!ENABLED)("webhook SQL functions (real database)", () => {
  beforeAll(() => {
    if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_URL === URL_) {
      throw new Error(
        "SUPABASE_TEST_URL equals NEXT_PUBLIC_SUPABASE_URL. Refusing to run destructive tests against the app's own database.",
      );
    }
    const opts = { auth: { persistSession: false, autoRefreshToken: false } };
    admin = createClient(URL_ as string, SERVICE_KEY as string, opts);
    if (ANON_KEY) anon = createClient(URL_ as string, ANON_KEY, opts);
  });

  afterAll(async () => {
    if (!admin) return;
    await admin.from("clerk_user_sync_state").delete().in("clerk_user_id", userIds);
    await admin.from("profiles").delete().in("id", userIds);
    await admin.from("webhook_events").delete().in("id", clerkEventIds);
    await admin.from("stripe_events").delete().in("id", stripeEventIds);
  });

  /* ------------------------ Database self-checks -------------------------- */

  describe("database self-checks (the app's own guards)", () => {
    it("assert_production_ready() reports every check ok", async () => {
      const { data, error } = await admin.rpc("assert_production_ready");
      expect(error).toBeNull();
      const failing = (data as { check_name: string; ok: boolean; detail: string }[]).filter((r) => !r.ok);
      expect(failing).toEqual([]);
    });

    it("api_surface_violations() is empty (no unreviewed browser-role exposure)", async () => {
      const { data, error } = await admin.rpc("api_surface_violations");
      expect(error).toBeNull();
      expect(data).toEqual([]);
    });
  });

  /* ---------------------------- Clerk ------------------------------------- */

  describe("process_clerk_webhook", () => {
    it("creates a profile with role=customer", async () => {
      const uid = newUser("create");
      const { data, error } = await clerk({ type: "user.created", ts: iso(), userId: uid });
      expect(error).toBeNull();
      expect(data).toMatchObject({ status: "processed", user_id: uid });

      const p = await getProfile(uid);
      expect(p).toMatchObject({ email: "ada@example.com", full_name: "Ada Lovelace", role: "customer" });
    });

    it("returns 'duplicate' for a redelivered event id and changes nothing", async () => {
      const uid = newUser("dup");
      const eventId = clerkEventId();
      await clerk({ eventId, type: "user.created", ts: iso(), userId: uid });

      const again = await clerk({
        eventId,
        type: "user.created",
        ts: iso(5000),
        userId: uid,
        profile: profile({ full_name: "Changed By Replay" }),
      });
      expect(again.error).toBeNull();
      expect(again.data).toMatchObject({ status: "duplicate", event_id: eventId });
      expect((await getProfile(uid))?.full_name).toBe("Ada Lovelace");
    });

    it("ignores an OLDER event delivered late ('stale') and keeps the newer data", async () => {
      const uid = newUser("stale");
      await clerk({ ts: iso(10_000), userId: uid, profile: profile({ full_name: "Newest" }) });

      const late = await clerk({ ts: iso(1_000), userId: uid, profile: profile({ full_name: "Oldest" }) });
      expect(late.data).toMatchObject({ status: "stale" });
      expect((await getProfile(uid))?.full_name).toBe("Newest");
    });

    it("applies a NEWER event", async () => {
      const uid = newUser("newer");
      await clerk({ ts: iso(), userId: uid, profile: profile({ full_name: "Before" }) });
      const r = await clerk({ ts: iso(60_000), userId: uid, profile: profile({ full_name: "After" }) });
      expect(r.data).toMatchObject({ status: "processed" });
      expect((await getProfile(uid))?.full_name).toBe("After");
    });

    it("breaks timestamp ties deterministically by event id", async () => {
      const uid = newUser("tie");
      await clerk({ eventId: clerkEventId("b"), ts: iso(), userId: uid, profile: profile({ full_name: "B" }) });

      const lower = await clerk({ eventId: clerkEventId("a"), ts: iso(), userId: uid, profile: profile({ full_name: "A" }) });
      expect(lower.data).toMatchObject({ status: "stale" });
      expect((await getProfile(uid))?.full_name).toBe("B");

      const higher = await clerk({ eventId: clerkEventId("c"), ts: iso(), userId: uid, profile: profile({ full_name: "C" }) });
      expect(higher.data).toMatchObject({ status: "processed" });
      expect((await getProfile(uid))?.full_name).toBe("C");
    });

    it("NEVER demotes or alters role when user.updated arrives", async () => {
      const uid = newUser("role");
      await clerk({ type: "user.created", ts: iso(), userId: uid });
      const promote = await admin.from("profiles").update({ role: "admin" }).eq("id", uid);
      expect(promote.error).toBeNull();

      await clerk({ ts: iso(30_000), userId: uid, profile: profile({ full_name: "Renamed" }) });
      const p = await getProfile(uid);
      expect(p?.full_name).toBe("Renamed");
      expect(p?.role).toBe("admin");
    });

    it("a hostile profile payload cannot smuggle in a role", async () => {
      const uid = newUser("smuggle");
      await clerk({
        type: "user.created",
        ts: iso(),
        userId: uid,
        profile: { ...profile(), role: "admin" },
      });
      expect((await getProfile(uid))?.role).toBe("customer");
    });

    it("user.deleted scrubs PII and resets role", async () => {
      const uid = newUser("delete");
      await clerk({ type: "user.created", ts: iso(), userId: uid });
      await admin.from("profiles").update({ role: "admin" }).eq("id", uid);

      const del = await clerk({ type: "user.deleted", ts: iso(60_000), userId: uid, profile: null });
      expect(del.data).toMatchObject({ status: "processed" });

      const p = await getProfile(uid);
      expect(p).toMatchObject({ email: null, full_name: null, avatar_url: null, username: null, phone: null, role: "customer" });
    });

    it("a late user.created cannot resurrect a deleted user", async () => {
      const uid = newUser("resurrect");
      await clerk({ type: "user.deleted", ts: iso(60_000), userId: uid, profile: null });
      const late = await clerk({ type: "user.created", ts: iso(), userId: uid });
      expect(late.data).toMatchObject({ status: "stale" });
      const p = await getProfile(uid);
      expect(p?.email ?? null).toBeNull();
    });

    it("keeps the profile saveable when a username is already taken", async () => {
      const a = newUser("uname-a");
      const b = newUser("uname-b");
      const username = `taken_${run}`;
      await clerk({ type: "user.created", ts: iso(), userId: a, profile: profile({ username }) });

      const r = await clerk({ type: "user.created", ts: iso(), userId: b, profile: profile({ username, email: "b@example.com" }) });
      expect(r.error).toBeNull();
      expect(r.data).toMatchObject({ status: "processed" });
      expect((await getProfile(b))?.username ?? null).toBeNull();
      expect((await getProfile(a))?.username).toBe(username);
    });

    it.each([
      ["blank event id", { eventId: "  " }],
      ["blank user id", { userId: "  " }],
      ["unsupported event type", { type: "user.banned" }],
    ])("rejects invalid arguments: %s", async (_label, over) => {
      const uid = newUser("invalid");
      const { error } = await clerk({ ts: iso(), userId: uid, ...over });
      expect(error).not.toBeNull();
    });

    it("rejects user.created without a profile payload", async () => {
      const uid = newUser("noprofile");
      const { error } = await clerk({ type: "user.created", ts: iso(), userId: uid, profile: null });
      expect(error?.message).toMatch(/profile payload required/i);
    });

    it("does not record the event when processing fails (so a retry can succeed)", async () => {
      const uid = newUser("rollback");
      const eventId = clerkEventId();
      const bad = await clerk({ eventId, type: "user.created", ts: iso(), userId: uid, profile: null });
      expect(bad.error).not.toBeNull();

      const retry = await clerk({ eventId, type: "user.created", ts: iso(), userId: uid });
      expect(retry.error).toBeNull();
      expect(retry.data).toMatchObject({ status: "processed" });
    });

    it("handles a burst of concurrent deliveries of the same event exactly once", async () => {
      const uid = newUser("concurrent");
      const eventId = clerkEventId();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => clerk({ eventId, type: "user.created", ts: iso(), userId: uid })),
      );
      expect(results.every((r) => r.error === null)).toBe(true);
      const statuses = results.map((r) => (r.data as { status: string }).status);
      expect(statuses.filter((s) => s === "processed")).toHaveLength(1);
      expect(statuses.filter((s) => s === "duplicate")).toHaveLength(7);
    });

    it.skipIf(!ANON_KEY)("is not callable by the anon role", async () => {
      const { error } = await (anon as SupabaseClient).rpc("process_clerk_webhook", {
        p_event_id: clerkEventId(),
        p_event_type: "user.updated",
        p_event_timestamp: iso(),
        p_user_id: newUser("anon"),
        p_profile: profile(),
      });
      expect(error).not.toBeNull();
    });
  });

  /* ---------------------------- Stripe ------------------------------------ */

  describe("process_stripe_event", () => {
    const stripeEvent = (over: Record<string, unknown> = {}) => ({
      id: stripeEventId(),
      object: "event",
      type: "checkout.session.completed",
      created: Math.floor(T / 1000),
      livemode: false,
      data: { object: { id: `cs_test_${run}_${evCounter}`, object: "checkout.session" } },
      ...over,
    });

    const call = (event: unknown) => admin.rpc("process_stripe_event", { p_event: event });

    it.each([
      ["bad id format", () => stripeEvent({ id: "not_an_event_id" })],
      ["id with illegal characters", () => stripeEvent({ id: "evt_bad id; drop table" })],
      ["missing type", () => stripeEvent({ type: undefined })],
      ["blank type", () => stripeEvent({ type: "  " })],
      ["missing data.object", () => stripeEvent({ data: {} })],
      ["data.object not an object", () => stripeEvent({ data: { object: "x" } })],
      ["created not a number", () => stripeEvent({ created: "yesterday" })],
    ])("raises on an invalid event: %s", async (_label, build) => {
      const { error } = await call(build());
      expect(error?.message).toMatch(/invalid stripe event/i);
    });

    it("records the event once and answers 'duplicate' on redelivery", async () => {
      const event = stripeEvent();
      const first = await call(event);
      expect(first.error).toBeNull();
      const firstStatus = (first.data as { status: string }).status;

      const second = await call(event);
      expect(second.error).toBeNull();

      if (firstStatus !== "failed") {
        expect(second.data).toMatchObject({ status: "duplicate", previous_status: firstStatus });
      }
      const { data: rows } = await admin.from("stripe_events").select("id").eq("id", event.id);
      expect(rows).toHaveLength(1);
    });

    it("processes a burst of concurrent identical deliveries exactly once", async () => {
      const event = stripeEvent();
      const results = await Promise.all(Array.from({ length: 8 }, () => call(event)));
      expect(results.every((r) => r.error === null)).toBe(true);

      const statuses = results.map((r) => (r.data as { status: string }).status);
      if (!statuses.includes("failed")) {
        expect(statuses.filter((s) => s !== "duplicate")).toHaveLength(1);
      }
      const { data: rows } = await admin.from("stripe_events").select("id").eq("id", event.id);
      expect(rows).toHaveLength(1);
    });

    it("never throws to the caller for an event referencing an unknown order (returns a status instead)", async () => {
      const { data, error } = await call(
        stripeEvent({ type: "charge.refunded", data: { object: { id: "ch_unknown", object: "charge", payment_intent: "pi_unknown" } } }),
      );
      expect(error).toBeNull();
      expect(["processed", "ignored", "deferred", "failed"]).toContain((data as { status: string }).status);
    });

    it.skipIf(!ANON_KEY)("is not callable by the anon role", async () => {
      const { error } = await (anon as SupabaseClient).rpc("process_stripe_event", { p_event: stripeEvent() });
      expect(error).not.toBeNull();
    });
  });
});
