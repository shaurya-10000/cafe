/**
 * @file Stripe -> Supabase payment event webhook.
 *
 * ## Purpose
 * Receives payment lifecycle events from Stripe (checkout completion, async
 * payment outcomes, refunds, disputes), authenticates them, and passes each
 * one to the `process_stripe_event` Postgres function (RPC). All business
 * logic (updating orders and payments, de-duplication, state transitions)
 * lives in that function so it runs atomically in one database transaction.
 * This route is intentionally a thin, stateless adapter.
 *
 * ## Request lifecycle
 *   1. Read the RAW request body and the `stripe-signature` header.
 *   2. Verify the signature. Nothing is trusted or persisted before this.
 *   3. Acknowledge (2xx) event types we do not handle so Stripe stops retrying.
 *   4. Forward the verified event to `process_stripe_event`.
 *   5. Translate the function's result into an HTTP status.
 *
 * ## Delivery semantics
 * Stripe delivers at-least-once and does NOT guarantee ordering. Failed
 * deliveries (any non-2xx) are retried with backoff. This handler therefore
 * relies on the database function to be idempotent per `event.id` (it reports
 * repeats as `duplicate`) and tolerant of out-of-order events (it may report
 * `deferred`).
 *
 * ## Response contract (how Stripe will react)
 *   - 200: handled. Covers `processed`, `ignored`, `duplicate` and `deferred`.
 *          The `status` field in the body says which.
 *   - 400: missing `stripe-signature` header or signature verification failed.
 *   - 500: the RPC threw, returned an error, returned nothing, or reported
 *          `failed`. This is the "please retry" signal to Stripe.
 *
 * ## Required environment variables
 *   - STRIPE_SECRET_KEY
 *   - STRIPE_WEBHOOK_SECRET (the endpoint's signing secret, `whsec_...`; this
 *     differs per endpoint and per mode, so test and live must not be mixed)
 *   - NEXT_PUBLIC_SUPABASE_URL
 *   - SUPABASE_SERVICE_ROLE_KEY (server-only, bypasses RLS; never expose it)
 *
 * ## Operational notes
 *   - Every event type in `HANDLED_EVENT_TYPES` must also be enabled on the
 *     webhook endpoint in the Stripe dashboard, or it will never arrive.
 *   - A `deferred` result is acknowledged with 200, so Stripe will NOT redeliver
 *     it. Make sure the database side has its own mechanism to reprocess
 *     deferred events, otherwise they are silently stranded.
 */

import { NextResponse } from "next/server";
import Stripe from "stripe";
import { createClient as createServiceRoleClient } from "@supabase/supabase-js";

/**
 * Pin to the Node.js runtime. Stripe's signature verification uses Node
 * crypto APIs and must not run on the Edge runtime.
 */
export const runtime = "nodejs";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Fail fast at module load: a misconfigured deployment should crash loudly on
// boot (or when this module is first evaluated) rather than return confusing
// errors on live payment events.
if (!STRIPE_SECRET_KEY) throw new Error("Missing STRIPE_SECRET_KEY.");
if (!STRIPE_WEBHOOK_SECRET) throw new Error("Missing STRIPE_WEBHOOK_SECRET.");
if (!supabaseUrl) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL.");
if (!supabaseServiceRoleKey) throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY.");

// Re-bind to non-optional `string` constants. TypeScript does not carry the
// narrowing from the guards above into later closures, so without this the
// values could still be typed `string | undefined` where they are used.
const stripeSecret: string = STRIPE_SECRET_KEY;
const stripeWebhookSecret: string = STRIPE_WEBHOOK_SECRET;

/**
 * Stripe SDK client. In this route it is used only for
 * `webhooks.constructEvent` (signature verification); no Stripe API calls are
 * made. No `apiVersion` is passed, so the SDK's pinned default applies. Note
 * that the shape of the event payload is determined by the API version set on
 * the webhook endpoint in the Stripe dashboard, not by this client.
 */
const stripe = new Stripe(stripeSecret);

/**
 * Privileged Supabase client (service role).
 *
 * SECURITY: the service-role key bypasses Row Level Security. Use it only
 * server-side and only after the request has been authenticated by signature
 * verification.
 *
 * Session persistence and token refresh are disabled because this is a
 * stateless server context with no user session to maintain.
 */
const supabaseAdmin = createServiceRoleClient(supabaseUrl, supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/**
 * Runtime allow-list of Stripe events this integration processes, grouped by
 * the flow they belong to:
 *   - Checkout: `checkout.session.completed`, `.async_payment_succeeded`,
 *     `.async_payment_failed`, `.expired`
 *   - Refunds: `charge.refunded`, `charge.refund.updated`, `refund.updated`,
 *     `refund.failed`
 *   - Disputes: `charge.dispute.created`, `charge.dispute.closed`
 *
 * Anything else is acknowledged and ignored. Keep this list in sync with the
 * events enabled on the Stripe endpoint and with what `process_stripe_event`
 * knows how to handle.
 */
const HANDLED_EVENT_TYPES: ReadonlySet<string> = new Set([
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
]);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Result object returned by the `process_stripe_event` database function.
 *
 * `status` meanings (as consumed by this handler):
 *   - `processed`: the event was applied.
 *   - `ignored`: valid event, nothing to do (for example it does not match any
 *     known order).
 *   - `duplicate`: this `event_id` was already processed; safe no-op.
 *   - `deferred`: the event could not be applied yet (for example it arrived
 *     before the state it depends on). Acknowledged with 200; see the
 *     operational notes in the file header.
 *   - `failed`: processing failed; surfaced as HTTP 500 so Stripe retries.
 *
 * The remaining fields are optional diagnostics and are not all present for
 * every status. This is a hand-maintained mirror of the SQL function's return
 * shape, so update both together.
 */
interface ProcessStripeEventResult {
  status: "processed" | "ignored" | "duplicate" | "deferred" | "failed";
  event_id: string;
  detail?: string;
  error?: string;
  order_id?: string;
  payment_id?: string;
  previous_status?: string;
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

/**
 * `POST` handler for Stripe webhook deliveries.
 *
 * Register this route as an endpoint URL in the Stripe dashboard. It must be
 * publicly reachable and excluded from any user-auth middleware, since the
 * caller is Stripe and authenticity is established by the signature.
 */
export async function POST(req: Request) {
  // The signature is computed over the exact bytes Stripe sent, so the body
  // must be read as raw text. Do NOT use `req.json()` first: re-serializing a
  // parsed object can change whitespace or key order and break verification.
  const body = await req.text();
  const sig = req.headers.get("stripe-signature");

  if (!sig) {
    return NextResponse.json({ error: "Missing stripe-signature header" }, { status: 400 });
  }

  // Authenticate the delivery. `constructEvent` validates the HMAC signature
  // against the raw body and also rejects timestamps outside Stripe's default
  // tolerance window (5 minutes), which blocks replay of captured requests.
  // The underlying error is logged for debugging but never returned to the
  // caller.
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, stripeWebhookSecret);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Stripe webhook signature verification failed:", message);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Return 200 for event types we do not handle. A non-2xx would make Stripe
  // retry events we will never act on, creating pointless noise and load.
  if (!HANDLED_EVENT_TYPES.has(event.type)) {
    return NextResponse.json({ received: true, eventId: event.id, status: "ignored", detail: "unhandled_event_type" });
  }

  // Hand the entire verified event to Postgres. Dedupe (by event ID), state
  // transitions and writes all happen inside one transaction there, which
  // avoids the race conditions of doing them as separate client-side queries.
  // `data` is `unknown` until validated below, because the RPC return type is
  // not generated.
  let data: unknown;
  let error: { message: string } | null;
  try {
    ({ data, error } = await supabaseAdmin.rpc("process_stripe_event", { p_event: event }));
  } catch (err) {
    // Network-level or client failure (as opposed to a database error, which
    // arrives via `error`). Treated the same: 500 so Stripe retries.
    console.error("process_stripe_event RPC threw:", {
      eventId: event.id,
      eventType: event.type,
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }

  if (error) {
    console.error("process_stripe_event RPC failed:", { eventId: event.id, eventType: event.type, error: error.message });
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }

  // The function is expected to always return a result object. A null here
  // means something is wrong on the database side. Fail loudly with a 500 so
  // Stripe retries instead of silently acknowledging an event that may not
  // have been recorded.
  const result = data as ProcessStripeEventResult | null;
  if (!result) {
    console.error("process_stripe_event returned no data:", { eventId: event.id, eventType: event.type });
    return NextResponse.json({ error: "Empty webhook response" }, { status: 500 });
  }

  // The database reported a processing failure. Return 500 so Stripe retries;
  // this is safe because the function is idempotent per event ID. The detail
  // goes into the body for the Stripe dashboard's delivery log, which helps
  // when debugging failed deliveries.
  if (result.status === "failed") {
    console.error("Stripe event processing failed:", { eventId: event.id, eventType: event.type, error: result.error });
    return NextResponse.json({ received: false, eventId: event.id, detail: result.error ?? "processing failed" }, { status: 500 });
  }

  // `processed`, `ignored`, `duplicate` and `deferred` all acknowledge the
  // delivery with 200 so Stripe considers it delivered.
  return NextResponse.json({ received: true, eventId: event.id, status: result.status, detail: result.detail ?? null });
}