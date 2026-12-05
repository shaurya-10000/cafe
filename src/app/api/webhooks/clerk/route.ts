/**
 * @file Clerk -> Supabase user synchronization webhook.
 *
 * ## Purpose
 * Receives `user.created`, `user.updated` and `user.deleted` events from Clerk
 * and mirrors them into Supabase by calling the `process_clerk_webhook`
 * Postgres function (RPC). Clerk stays the source of truth for identity; the
 * Supabase tables hold a local projection so the rest of the app can join
 * against user data without calling Clerk at request time.
 *
 * ## Request lifecycle
 *   1. Require the `svix-id` header (the delivery's unique event ID).
 *   2. Snapshot the raw body (needed only for a timestamp fallback, see below).
 *   3. Verify the Svix signature via `verifyWebhook`. Nothing before this
 *      step may be trusted, and nothing is persisted before it succeeds.
 *   4. Acknowledge (2xx) event types we do not handle so Clerk stops retrying.
 *   5. Resolve a trustworthy event timestamp.
 *   6. Build the profile payload (create/update only) and hand everything to
 *      the database function in one RPC call.
 *
 * ## Delivery semantics
 * Svix delivers at-least-once and does NOT guarantee ordering. The handler
 * therefore forwards both the event ID (`p_event_id`) and the event timestamp
 * (`p_event_timestamp`) to the database so that `process_clerk_webhook` can
 * deduplicate replays and discard stale events. This route is intentionally a
 * thin, stateless adapter; all idempotency and ordering decisions live in
 * Postgres, where they can be made atomically in a single transaction.
 *
 * ## Response contract (how Clerk/Svix will react)
 *   - 200: processed, or deliberately ignored (unsupported event type).
 *   - 400: malformed request (missing svix-id, bad signature, no user ID).
 *   - 500: transient/unknown failure; Svix treats any non-2xx as a failed
 *          delivery and retries with backoff, so 500 is the "please retry" signal.
 *
 * ## Required environment variables
 *   - NEXT_PUBLIC_SUPABASE_URL
 *   - SUPABASE_SERVICE_ROLE_KEY (server-only, bypasses RLS; never expose it)
 *   - CLERK_WEBHOOK_SIGNING_SECRET (legacy name CLERK_WEBHOOK_SECRET also accepted)
 */

import { verifyWebhook } from "@clerk/nextjs/webhooks";
import { createClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";

/**
 * Pin to the Node.js runtime. Signature verification and the service-role
 * Supabase client rely on Node APIs and must not run on the Edge runtime.
 */
export const runtime = "nodejs";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const _supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const _supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Accept the legacy variable name so existing deployments keep working.
const _clerkWebhookSigningSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET ?? process.env.CLERK_WEBHOOK_SECRET;

// Fail fast at module load: a misconfigured deployment should crash loudly on
// boot (or at build time when this module is evaluated) rather than return
// confusing 500s on live webhook deliveries.
if (!_supabaseUrl) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL.");
if (!_supabaseServiceRoleKey) throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY.");
if (!_clerkWebhookSigningSecret) throw new Error("Missing CLERK_WEBHOOK_SIGNING_SECRET (or CLERK_WEBHOOK_SECRET).");

// Re-bind to non-optional `string` constants. TypeScript does not carry the
// narrowing from the guards above into function closures, so without this the
// values would still be typed `string | undefined` where they are used.
const supabaseUrl: string = _supabaseUrl;
const supabaseServiceRoleKey: string = _supabaseServiceRoleKey;
const clerkWebhookSigningSecret: string = _clerkWebhookSigningSecret;

/**
 * Privileged Supabase client (service role).
 *
 * SECURITY: the service-role key bypasses Row Level Security. This client must
 * only ever be used server-side, and only after the request has been
 * authenticated by signature verification.
 *
 * Session persistence and token refresh are disabled because this is a
 * stateless server context with no user session to maintain.
 */
const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

/** Runtime allow-list of events this handler processes. Everything else is acknowledged and ignored. */
const SUPPORTED_EVENTS = new Set(["user.created", "user.updated", "user.deleted"]);

/** Discriminated union of every event Clerk's `verifyWebhook` can return. */
type ClerkWebhookEvent = Awaited<ReturnType<typeof verifyWebhook>>;
/** The user lifecycle events handled here. Keep in sync with `SUPPORTED_EVENTS`. */
type SupportedUserEvent = Extract<ClerkWebhookEvent, { type: "user.created" | "user.updated" | "user.deleted" }>;
/** Events that carry a full user object to project. `user.deleted` carries only an ID, so it is excluded. */
type SupportedProfileEvent = Extract<ClerkWebhookEvent, { type: "user.created" | "user.updated" }>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Determines the timestamp used by the database to order events for a user.
 *
 * Because delivery order is not guaranteed, this value is what lets the
 * database decide whether an incoming event is newer than what it has already
 * applied. Sources are tried from most to least authoritative:
 *
 *   1. `event` (preferred): the `timestamp` field in the Clerk payload, in
 *      epoch **milliseconds**. It reflects when the change happened in Clerk.
 *   2. `svix-header`: the `svix-timestamp` header, in epoch **seconds**
 *      (hence the `* 1000`). It reflects when this delivery attempt was sent,
 *      so it is a weaker ordering signal, particularly for retried deliveries.
 *   3. `now`: server receipt time. Last resort; ordering is effectively
 *      arrival order at that point.
 *
 * The `source` is returned so callers can log when a degraded fallback is used.
 *
 * @param event - The signature-verified Clerk event.
 * @param svixTimestampHeader - Raw value of the `svix-timestamp` header, if present.
 * @param rawBody - Raw request body captured before verification, used only as a fallback for payload `timestamp`.
 */
function resolveEventTimestamp(event: ClerkWebhookEvent, svixTimestampHeader: string | null, rawBody: string): { date: Date; source: "event" | "svix-header" | "now" } {
  // `timestamp` exists on the wire but is not part of every version's TS types
  // (or runtime output), so read it through a deliberately loose cast.
  let payloadTs = (event as unknown as { timestamp?: unknown }).timestamp;
  if (payloadTs === undefined) {
    // Older @clerk/backend releases strip `timestamp` from the verified event.
    // verifyWebhook has already authenticated this body, so reading it is safe.
    try {
      payloadTs = (JSON.parse(rawBody) as { timestamp?: unknown } | null)?.timestamp;
    } catch {
      /* fall through to the svix header */
    }
  }
  // Accept only a positive, finite number. Anything else (string, NaN, 0,
  // negative) is treated as absent rather than risking a bogus ordering value.
  if (typeof payloadTs === "number" && Number.isFinite(payloadTs) && payloadTs > 0) {
    const date = new Date(payloadTs);
    if (!Number.isNaN(date.getTime())) return { date, source: "event" };
  }
  if (svixTimestampHeader) {
    // The header is a string of epoch seconds; convert to milliseconds for Date.
    const seconds = Number(svixTimestampHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      const date = new Date(seconds * 1000);
      if (!Number.isNaN(date.getTime())) return { date, source: "svix-header" };
    }
  }
  return { date: new Date(), source: "now" };
}

/**
 * Maps a Clerk user object to the profile shape expected by the
 * `process_clerk_webhook` RPC (`p_profile`).
 *
 * Normalization rules:
 *   - Email/phone: prefer the user's designated primary entry; if the primary
 *     ID does not resolve, fall back to the first entry; otherwise `null`.
 *   - Full name: first + last name with blanks removed. If the user has no
 *     name, derive one from the email local-part, and finally fall back to the
 *     literal "Customer" so the column is never empty.
 *   - Optional fields (`image_url`, `username`) are normalized to `null`
 *     instead of `undefined` so they serialize explicitly over RPC.
 *   - `updated_at` is Clerk's own last-modified time (epoch ms), converted to
 *     ISO-8601 for Postgres.
 *
 * @throws {Error} If `updated_at` is not a valid date. The caller treats this
 * as a processing failure (HTTP 500) rather than writing a bad timestamp.
 */
function buildProfilePayload(event: SupportedProfileEvent) {
  const { email_addresses, primary_email_address_id, phone_numbers, primary_phone_number_id, first_name, last_name, image_url, username, updated_at } = event.data;
  const primaryEmail = email_addresses?.find((email: { id: string; email_address: string }) => email.id === primary_email_address_id)?.email_address ?? email_addresses?.[0]?.email_address ?? null;
  const primaryPhone = phone_numbers?.find((phone: { id: string; phone_number: string }) => phone.id === primary_phone_number_id)?.phone_number ?? phone_numbers?.[0]?.phone_number ?? null;
  // The type-guard filter drops null/undefined/whitespace-only name parts so
  // we never produce strings like "null Doe" or a dangling space.
  const fullName = [first_name, last_name].filter((value): value is string => typeof value === "string" && value.trim().length > 0).join(" ").trim() || (primaryEmail ? primaryEmail.split("@")[0] : "Customer");
  const updatedAt = new Date(updated_at);
  if (Number.isNaN(updatedAt.getTime())) throw new Error("Invalid Clerk user updated_at timestamp.");
  return { email: primaryEmail, full_name: fullName, avatar_url: image_url ?? null, username: username ?? null, phone: primaryPhone, updated_at: updatedAt.toISOString() };
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

/**
 * `POST` handler for Clerk webhook deliveries.
 *
 * Intended to be registered as the endpoint URL in the Clerk dashboard with
 * the `user.created`, `user.updated` and `user.deleted` events enabled. The
 * route must be publicly reachable and excluded from any auth middleware, since
 * the caller is Clerk and authenticity is established by the Svix signature.
 */
export async function POST(req: NextRequest) {
  // `svix-id` uniquely identifies this event across redelivery attempts, which
  // makes it the idempotency key for the database. Reject early without it.
  const webhookId = req.headers.get("svix-id");
  if (!webhookId || webhookId.trim().length === 0) {
    return NextResponse.json({ error: "Missing webhook event ID" }, { status: 400 });
  }

  // Some @clerk/backend versions drop `timestamp` from the verified event, so
  // keep our own copy of the raw body (it is only trusted after verification).
  // `clone()` is required because a Request body is a one-shot stream and
  // `verifyWebhook` needs to consume the original. A failed read degrades to an
  // empty string, which only disables the timestamp fallback.
  const rawBody = await req.clone().text().catch(() => "");

  // Authenticate the delivery. verifyWebhook validates the Svix signature
  // headers against the raw body and also rejects stale/replayed timestamps.
  // Any failure here is treated as untrusted input and is never processed.
  let event: ClerkWebhookEvent;
  try {
    event = await verifyWebhook(req, { signingSecret: clerkWebhookSigningSecret });
  } catch (error: unknown) {
    console.error("Clerk webhook verification failed:", error);
    return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
  }

  // Return 200 for event types we do not handle. A non-2xx would cause Svix to
  // retry events we will never act on, creating pointless noise and load.
  if (!SUPPORTED_EVENTS.has(event.type)) {
    return NextResponse.json({ success: true, ignored: true, eventType: event.type });
  }

  // Safe narrowing: the allow-list check above guarantees the event type, but
  // TypeScript cannot infer that from a `Set.has` call, so cast explicitly.
  const supportedEvent = event as SupportedUserEvent;
  const ts = resolveEventTimestamp(event, req.headers.get("svix-timestamp"), rawBody);
  if (ts.source !== "event") {
    // Not an error, but worth surfacing: ordering guarantees are weaker when
    // we could not use the payload's own timestamp.
    console.warn("Clerk webhook payload had no usable timestamp; ordering falls back to:", { eventId: webhookId, source: ts.source });
  }
  const eventTimestamp: Date = ts.date;
  const userId = supportedEvent.data.id;

  // Defensive check: every supported event should carry a user ID, but we
  // never want to call the database with an empty key.
  if (typeof userId !== "string" || userId.trim().length === 0) {
    console.error("Clerk webhook payload is missing user ID:", { eventId: webhookId, eventType: supportedEvent.type });
    return NextResponse.json({ error: "Webhook payload is missing user ID" }, { status: 400 });
  }

  try {
    // `user.deleted` carries no profile data, so `p_profile` is null and the
    // database function is expected to remove/deactivate the user instead.
    const profile = supportedEvent.type === "user.created" || supportedEvent.type === "user.updated" ? buildProfilePayload(supportedEvent) : null;

    // Single RPC so deduplication (event ID), ordering (event timestamp) and
    // the data write happen atomically in one Postgres transaction. Doing
    // these as separate client-side queries would reintroduce race conditions
    // between concurrent deliveries.
    const { data, error } = await supabaseAdmin.rpc("process_clerk_webhook", {
      p_event_id: webhookId,
      p_event_type: supportedEvent.type,
      p_event_timestamp: eventTimestamp.toISOString(),
      p_user_id: userId,
      p_profile: profile,
    });

    if (error) {
      // Return 500 so Svix retries; the RPC is idempotent by event ID, which
      // makes retrying safe. Log full context for debugging, but expose
      // nothing about the failure to the caller.
      console.error("Clerk webhook database transaction failed:", { eventId: webhookId, eventType: supportedEvent.type, userId, error });
      return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
    }

    // `result` is whatever the RPC returns (for example whether the event was
    // applied, deduplicated or skipped as stale). Duplicates and stale events
    // are still reported as success so Svix does not retry them.
    return NextResponse.json({ success: true, result: data });
  } catch (error: unknown) {
    // Catch-all for anything thrown outside the RPC error channel, including
    // `buildProfilePayload` rejecting an invalid `updated_at`.
    console.error("Unexpected Clerk webhook handler error:", { eventId: webhookId, eventType: supportedEvent.type, userId, error });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}