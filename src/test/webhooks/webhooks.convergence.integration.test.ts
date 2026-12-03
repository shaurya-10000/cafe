// @vitest-environment node
/**
 * Convergence properties for the webhook SQL functions, against a REAL database.
 *
 * Example-based tests prove specific orderings. This file proves the property
 * that actually matters in production, where Svix and Stripe deliver events
 * late, duplicated, reordered and concurrently:
 *
 *   For ANY set of events for one user, delivered in ANY order, with ANY
 *   duplicates, sequentially OR concurrently, the final database state equals
 *   the state produced by the event with the greatest (timestamp, event_id).
 *
 * fast-check generates the event sets and delivery orders, and shrinks any
 * failure to a minimal counter-example. Re-run a failure with the printed seed:
 *     FC_SEED=123456789 npx vitest run webhooks.convergence
 *
 * OPT-IN (same env vars as webhooks.db.integration.test.ts):
 *   SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_ROLE_KEY
 * Tunables: FC_RUNS (default 40).
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const URL_ = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const ENABLED = Boolean(URL_ && SERVICE_KEY);
const NUM_RUNS = Number(process.env.FC_RUNS ?? 40);
const SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : undefined;

const run = Math.random().toString(36).slice(2, 8);
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

const userIds: string[] = [];
const clerkEventIds: string[] = [];
const stripeEventIds: string[] = [];

let admin: SupabaseClient;

/* ------------------------------- model ------------------------------------ */

type Kind = "user.created" | "user.updated" | "user.deleted";

interface Ev {
  id: string;
  kind: Kind;
  /** whole seconds after T0; small range on purpose so timestamps TIE often */
  tick: number;
  n: number;
}

const PII_NULL = { email: null, full_name: null, avatar_url: null, username: null, phone: null };

const profileOf = (e: Ev) => ({
  email: `u${e.n}@example.com`,
  full_name: `Name ${e.n}`,
  avatar_url: null,
  username: null,
  phone: null,
});

/** The event the database is specified to converge on: max (timestamp, id). */
function winner(events: Ev[]): Ev {
  return events.reduce((best, e) =>
    e.tick > best.tick || (e.tick === best.tick && e.id > best.id) ? e : best,
  );
}

function expectedState(events: Ev[]) {
  const w = winner(events);
  return {
    profile: w.kind === "user.deleted" ? PII_NULL : profileOf(w),
    sync: { last_event_id: w.id, last_event_at: T0 + w.tick * 1000, deleted: w.kind === "user.deleted" },
  };
}

/* ----------------------------- generators --------------------------------- */

const kindArb = fc.constantFrom<Kind>("user.created", "user.updated", "user.updated", "user.deleted");

/** 1..8 distinct events, ticks in 0..3 (forces timestamp ties), plus a delivery plan. */
const scenarioArb = fc
  .record({
    kinds: fc.array(fc.record({ kind: kindArb, tick: fc.integer({ min: 0, max: 3 }) }), { minLength: 1, maxLength: 8 }),
    // sort keys => a uniformly random permutation of the delivery order
    orderKeys: fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
    // indices of events to deliver an extra time (duplicates / retries)
    dupes: fc.array(fc.nat({ max: 7 }), { maxLength: 5 }),
  })
  .map(({ kinds, orderKeys, dupes }) => {
    const prefix = `msg_${run}_${Math.random().toString(36).slice(2, 8)}`;
    const events: Ev[] = kinds.map((k, n) => ({ ...k, n, id: `${prefix}_${String(n).padStart(3, "0")}` }));
    const order = events
      .map((e, i) => ({ e, key: orderKeys[i] ?? 0 }))
      .sort((a, b) => a.key - b.key)
      .map((x) => x.e);
    const extras = dupes.filter((d) => d < events.length).map((d) => events[d]);
    // Duplicates are appended after a shuffle-position so they interleave.
    const deliveries = [...order];
    extras.forEach((e, i) => deliveries.splice((i * 3 + 1) % (deliveries.length + 1), 0, e));
    return { events, deliveries };
  });

/* ------------------------------ plumbing ---------------------------------- */

function deliver(userId: string, e: Ev) {
  clerkEventIds.push(e.id);
  return admin.rpc("process_clerk_webhook", {
    p_event_id: e.id,
    p_event_type: e.kind,
    p_event_timestamp: new Date(T0 + e.tick * 1000).toISOString(),
    p_user_id: userId,
    p_profile: e.kind === "user.deleted" ? null : profileOf(e),
  });
}

async function observe(userId: string) {
  const prof = await admin
    .from("profiles")
    .select("email,full_name,avatar_url,username,phone,role")
    .eq("id", userId)
    .maybeSingle();
  expect(prof.error).toBeNull();
  const sync = await admin
    .from("clerk_user_sync_state")
    .select("last_event_id,last_event_at,deleted")
    .eq("clerk_user_id", userId)
    .maybeSingle();
  expect(sync.error).toBeNull();

  const p = prof.data as Record<string, unknown> | null;
  return {
    // "no row" and "row with every PII field nulled" are the same observable
    // state: the user's personal data is gone.
    profile: p
      ? { email: p.email, full_name: p.full_name, avatar_url: p.avatar_url, username: p.username, phone: p.phone }
      : PII_NULL,
    role: (p?.role as string | undefined) ?? "customer",
    sync: sync.data
      ? {
          last_event_id: sync.data.last_event_id as string,
          last_event_at: Date.parse(sync.data.last_event_at as string),
          deleted: sync.data.deleted as boolean,
        }
      : null,
  };
}

function freshUser() {
  const id = `user_prop_${run}_${Math.random().toString(36).slice(2, 10)}`;
  userIds.push(id);
  return id;
}

/* -------------------------------- tests ----------------------------------- */

describe.skipIf(!ENABLED)("webhook convergence (property-based, real database)", () => {
  beforeAll(() => {
    if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_URL === URL_) {
      throw new Error("SUPABASE_TEST_URL equals NEXT_PUBLIC_SUPABASE_URL. Refusing to run against the app's own database.");
    }
    admin = createClient(URL_ as string, SERVICE_KEY as string, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  });

  afterAll(async () => {
    if (!admin) return;
    await admin.from("clerk_user_sync_state").delete().in("clerk_user_id", userIds);
    await admin.from("profiles").delete().in("id", userIds);
    for (let i = 0; i < clerkEventIds.length; i += 200) {
      await admin.from("webhook_events").delete().in("id", clerkEventIds.slice(i, i + 200));
    }
    await admin.from("stripe_events").delete().in("id", stripeEventIds);
  });

  const fcParams = { numRuns: NUM_RUNS, ...(SEED !== undefined ? { seed: SEED } : {}) };

  describe("Clerk: process_clerk_webhook", () => {
    it(
      "SEQUENTIAL delivery in any order, with duplicates, converges on max(timestamp, event_id)",
      async () => {
        await fc.assert(
          fc.asyncProperty(scenarioArb, async ({ events, deliveries }) => {
            const uid = freshUser();
            const statusById = new Map<string, string[]>();

            for (const e of deliveries) {
              const { data, error } = await deliver(uid, e);
              expect(error).toBeNull();
              const list = statusById.get(e.id) ?? [];
              list.push((data as { status: string }).status);
              statusById.set(e.id, list);
            }

            // 1) every event id is applied-or-skipped exactly once; the rest are duplicates
            for (const [, statuses] of statusById) {
              expect(["processed", "stale"]).toContain(statuses[0]);
              expect(statuses.slice(1).every((s) => s === "duplicate")).toBe(true);
            }

            // 2) final state equals the specified winner
            const want = expectedState(events);
            const got = await observe(uid);
            expect(got.profile).toEqual(want.profile);
            expect(got.sync).toEqual(want.sync);
            expect(got.role).toBe("customer");
          }),
          fcParams,
        );
      },
      180_000,
    );

    it(
      "CONCURRENT delivery (all at once) converges on the same state",
      async () => {
        await fc.assert(
          fc.asyncProperty(scenarioArb, async ({ events, deliveries }) => {
            const uid = freshUser();
            const results = await Promise.all(deliveries.map((e) => deliver(uid, e)));
            for (const r of results) expect(r.error).toBeNull();

            const want = expectedState(events);
            const got = await observe(uid);
            expect(got.sync).toEqual(want.sync);
            expect(got.profile).toEqual(want.profile);
          }),
          fcParams,
        );
      },
      180_000,
    );

    it(
      "role granted out-of-band survives ANY sequence of later events (never demoted)",
      async () => {
        await fc.assert(
          fc.asyncProperty(scenarioArb, async ({ deliveries }) => {
            const uid = freshUser();
            // Seed: a profile that has been promoted to admin by an operator.
            const seed: Ev = { id: `msg_${run}_seed_${Math.random().toString(36).slice(2, 8)}`, kind: "user.created", tick: -1000, n: 999 };
            await deliver(uid, seed);
            const promote = await admin.from("profiles").update({ role: "admin" }).eq("id", uid);
            expect(promote.error).toBeNull();

            // user.deleted legitimately resets role, so only non-delete events here.
            const safe = deliveries.filter((e) => e.kind !== "user.deleted");
            for (const e of safe) await deliver(uid, e);

            const got = await observe(uid);
            expect(got.role).toBe("admin");
          }),
          { ...fcParams, numRuns: Math.max(10, Math.floor(NUM_RUNS / 2)) },
        );
      },
      180_000,
    );
  });

  describe("Stripe: process_stripe_event", () => {
    it(
      "any mix of duplicate concurrent deliveries records each event id exactly once",
      async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              distinct: fc.integer({ min: 1, max: 4 }),
              copies: fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 4, maxLength: 4 }),
            }),
            async ({ distinct, copies }) => {
              const prefix = `evt_prop_${run}_${Math.random().toString(36).slice(2, 8)}`;
              const events = Array.from({ length: distinct }, (_, i) => {
                const id = `${prefix}_${i}`;
                stripeEventIds.push(id);
                return {
                  id,
                  object: "event",
                  type: "checkout.session.completed",
                  created: Math.floor(T0 / 1000),
                  livemode: false,
                  data: { object: { id: `cs_test_${prefix}_${i}`, object: "checkout.session" } },
                };
              });
              const deliveries = events.flatMap((e, i) => Array.from({ length: copies[i] }, () => e));

              const results = await Promise.all(
                deliveries.map((e) => admin.rpc("process_stripe_event", { p_event: e })),
              );
              for (const r of results) expect(r.error).toBeNull();

              for (const e of events) {
                const statuses = results
                  .map((r, idx) => ({ s: (r.data as { status: string }).status, id: deliveries[idx].id }))
                  .filter((x) => x.id === e.id)
                  .map((x) => x.s);
                if (!statuses.includes("failed")) {
                  // exactly one delivery did the work; every other one was told "duplicate"
                  expect(statuses.filter((s) => s !== "duplicate")).toHaveLength(1);
                }
                const { data: rows } = await admin.from("stripe_events").select("id").eq("id", e.id);
                expect(rows).toHaveLength(1);
              }
            },
          ),
          { ...fcParams, numRuns: Math.max(10, Math.floor(NUM_RUNS / 2)) },
        );
      },
      180_000,
    );
  });
});

// Keeps `it` referenced for tooling when the suite is skipped.
void it;
