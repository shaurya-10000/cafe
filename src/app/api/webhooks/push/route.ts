/**
 * @file Web Push fan-out webhook.
 *
 * ## Purpose
 * Called by a Supabase Database Webhook whenever a row is INSERTed into the
 * notifications table. For each new notification it delivers a Web Push
 * message to every device the target user has subscribed, honouring the
 * user's mute settings, and records the outcome of every attempt in
 * `push_delivery_log` for observability.
 *
 * ## Request lifecycle
 *   1. Authenticate the caller via the shared `x-webhook-secret` header.
 *   2. Parse and shape-validate the database webhook payload.
 *   3. Ignore anything that is not an INSERT.
 *   4. Load the user's notification settings; skip (and log) if muted, either
 *      globally or for this notification type.
 *   5. Load the user's push subscriptions; skip (and log) if there are none.
 *   6. Send to all subscriptions in parallel; one device failing never blocks
 *      the others.
 *   7. Write one delivery-log row per attempt.
 *   8. Delete subscriptions the push service reports as permanently dead.
 *
 * ## Response contract
 *   - 200: handled. This includes deliberate skips (not an INSERT, muted, no
 *          subscriptions) AND the case where some or all device deliveries
 *          failed; per-device failures are reported in the delivery log, not
 *          via the HTTP status.
 *   - 400: malformed body or record. Permanent; retrying the same payload
 *          cannot succeed.
 *   - 401: missing or wrong shared secret.
 *   - 500: could not read settings or subscriptions from the database
 *          (transient infrastructure failure).
 *
 * ## Required environment variables
 *   - NEXT_PUBLIC_SUPABASE_URL
 *   - SUPABASE_SERVICE_ROLE_KEY (server-only, bypasses RLS; never expose it)
 *   - VAPID_SUBJECT, NEXT_PUBLIC_VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY
 *     (the VAPID identity the push services use to authenticate this server)
 *   - PUSH_WEBHOOK_SECRET (must match the header value configured on the
 *     Supabase Database Webhook)
 *
 * ## Known limitations
 *   - No idempotency: a redelivered webhook will push the same notification
 *     again. `notificationId` is included in the push payload so the client
 *     (service worker) can de-duplicate, for example by using it as the
 *     notification `tag`.
 *   - `body.table` is not validated. The shared secret is the only guard
 *     ensuring the payload comes from the intended webhook, so configure this
 *     endpoint on the notifications table only.
 */

import { createHash, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import webpush from "web-push";
import { createClient } from "@supabase/supabase-js";

/**
 * Pin to the Node.js runtime. `web-push` and `crypto.timingSafeEqual` depend
 * on Node APIs that are unavailable on the Edge runtime.
 */
export const runtime = "nodejs";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const _supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const _supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const _vapidSubject = process.env.VAPID_SUBJECT;
const _vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const _vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
const _pushWebhookSecret = process.env.PUSH_WEBHOOK_SECRET;

// Fail fast at module load: a misconfigured deployment should crash loudly on
// boot (or when this module is first evaluated) rather than return confusing
// errors on live webhook deliveries.
if (!_supabaseUrl) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL.");
if (!_supabaseServiceRoleKey) throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY.");
if (!_vapidSubject) throw new Error("Missing VAPID_SUBJECT.");
if (!_vapidPublicKey) throw new Error("Missing NEXT_PUBLIC_VAPID_PUBLIC_KEY.");
if (!_vapidPrivateKey) throw new Error("Missing VAPID_PRIVATE_KEY.");
if (!_pushWebhookSecret) throw new Error("Missing PUSH_WEBHOOK_SECRET.");

// Re-bind to non-optional `string` constants. TypeScript does not carry the
// narrowing from the guards above into function closures, so without this the
// values would still be typed `string | undefined` where they are used.
const supabaseUrl: string = _supabaseUrl;
const supabaseServiceRoleKey: string = _supabaseServiceRoleKey;
const pushWebhookSecret: string = _pushWebhookSecret;

// Registers the VAPID identity globally on the `web-push` module. Runs once at
// module load; every subsequent `sendNotification` call is signed with it.
webpush.setVapidDetails(_vapidSubject, _vapidPublicKey, _vapidPrivateKey);

/**
 * Privileged Supabase client (service role).
 *
 * SECURITY: the service-role key bypasses Row Level Security. This client must
 * only be used server-side, and only after the request has passed the shared
 * secret check.
 *
 * Session persistence and token refresh are disabled because this is a
 * stateless server context with no user session to maintain.
 */
const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/**
 * How long (seconds) a push service should hold an undelivered message for an
 * offline device. One hour: these notifications (order and booking updates)
 * lose their value quickly, and a stale push arriving much later is worse than
 * none at all.
 */
const PUSH_TTL_SECONDS = 60 * 60;

/** Per-request timeout (ms) for talking to a push service, so one slow endpoint cannot stall the whole fan-out. */
const PUSH_TIMEOUT_MS = 10_000;

/** Hostname suffix of Windows Notification Service (WNS) endpoints, used by Edge on Windows. See `isDeadSubscription`. */
const WNS_HOST_SUFFIX = ".notify.windows.com";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Subset of the notifications table row this handler relies on. */
interface NotificationRow {
  id: string;
  user_id: string;
  title: string;
  message: string;
  /** Free-form category; drives the deep-link target (`urlForType`) and per-type muting. */
  type: string;
  order_id?: string | null;
}

/** Envelope sent by a Supabase Database Webhook. `record` is the new row for INSERT events. */
interface DatabaseWebhookPayload {
  type: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  /** Untrusted until validated by `isNotificationRow`. */
  record?: unknown;
}

/** Outcome recorded for a notification, per device where applicable. */
type DeliveryLogStatus = "sent" | "failed" | "skipped_muted" | "skipped_no_subscription";

/** One row in `push_delivery_log`. `endpoint`/`http_status` are absent for user-level skips that never reached a device. */
interface DeliveryLogRow {
  notification_id: string;
  user_id: string;
  status: DeliveryLogStatus;
  endpoint?: string;
  http_status?: number | null;
  error_detail?: string;
}

// ---------------------------------------------------------------------------
// Validation and authentication helpers
// ---------------------------------------------------------------------------

/**
 * Runtime type guard for the webhook's `record`.
 *
 * The payload crosses a trust boundary, so TypeScript's static types are not
 * enough; this verifies every field the handler reads. `user_id` must also be
 * non-blank, since an empty value would silently query for "no user".
 * `order_id` is optional and not checked because it is only forwarded.
 */
function isNotificationRow(value: unknown): value is NotificationRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && typeof row.user_id === "string" && row.user_id.trim().length > 0 && typeof row.title === "string" && typeof row.message === "string" && typeof row.type === "string";
}

/**
 * SHA-256 digest of the expected secret, computed once at module load.
 *
 * Comparing digests instead of the raw secrets matters for two reasons:
 *   - `timingSafeEqual` throws if its inputs differ in length. Digests are
 *     always 32 bytes, so a wrong-length header cannot trigger an exception.
 *   - It avoids leaking the secret's length through timing or error behaviour.
 */
const expectedSecretDigest = createHash("sha256").update(pushWebhookSecret, "utf8").digest();

/**
 * Constant-time check of the `x-webhook-secret` header against the configured
 * secret, so response timing reveals nothing about how much of a guess matched.
 *
 * @param providedHeader - Raw header value, or `null` if absent.
 */
function isValidWebhookSecret(providedHeader: string | null): boolean {
  if (!providedHeader) return false;
  const providedDigest = createHash("sha256").update(providedHeader, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedSecretDigest);
}

// ---------------------------------------------------------------------------
// Notification routing helpers
// ---------------------------------------------------------------------------

/**
 * Maps a notification type to the in-app route opened when the user taps the
 * push notification.
 *
 * Customer-facing types land in the customer area, staff-facing types in the
 * admin area. Unknown types fall back to the home page, so adding a new type
 * on the backend degrades gracefully instead of producing a broken link.
 * Keep this in sync with the types the database actually emits.
 */
function urlForType(type: string): string {
  switch (type) {
    case "review_prompt":
    case "order_status":
    case "order_placed":
    case "payment_status":
    case "payment_failed":
      return "/customer?tab=active";
    case "new_order":
    case "refund_required":
    case "payment_dispute":
      return "/admin?tab=orders";
    case "new_booking":
      return "/admin?tab=reservations";
    case "booking_status":
    case "booking_reminder":
      return "/customer?tab=bookings";
    default:
      return "/";
  }
}

/**
 * Whether a push endpoint belongs to Windows Notification Service. Parsed with
 * `URL` and matched on the hostname (not a substring of the full string) so a
 * crafted path or query cannot spoof it. Unparseable endpoints return `false`.
 */
function isWnsEndpoint(endpoint: string): boolean {
  try {
    return new URL(endpoint).hostname.endsWith(WNS_HOST_SUFFIX);
  } catch {
    return false;
  }
}

/**
 * Decides whether a failed send means the subscription is permanently gone and
 * should be deleted.
 *
 *   - 404 / 410: the standard "subscription expired or unsubscribed" signals
 *     from push services.
 *   - 401 on WNS only: WNS answers 401 for an expired or invalid channel.
 *     Everywhere else a 401 more likely indicates a server-side VAPID problem,
 *     and treating it as dead would wipe valid subscriptions during a
 *     misconfiguration, so it is deliberately excluded.
 *
 * Any other status (429, 5xx, network errors) is treated as transient: the
 * subscription is kept and the failure is only logged.
 */
function isDeadSubscription(endpoint: string, statusCode?: number): boolean {
  if (statusCode === 404 || statusCode === 410) return true;
  if (statusCode === 401 && isWnsEndpoint(endpoint)) return true;
  return false;
}

/**
 * Writes a single delivery-log row on a best-effort basis.
 *
 * Observability must never break delivery, so a logging failure is reported to
 * the console and swallowed rather than thrown or surfaced in the response.
 */
async function logDelivery(row: DeliveryLogRow): Promise<void> {
  const { error } = await supabaseAdmin.from("push_delivery_log").insert(row);
  if (error) console.error("Push webhook: failed to write delivery log:", error);
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

/**
 * `POST` handler for the notifications-table Database Webhook.
 *
 * The endpoint is publicly reachable by design (the caller is Supabase), so it
 * must be excluded from any user-auth middleware. Authenticity is established
 * solely by the shared secret header.
 */
export async function POST(request: NextRequest) {
  // Authenticate before doing any work or touching the body.
  if (!isValidWebhookSecret(request.headers.get("x-webhook-secret"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: DatabaseWebhookPayload;
  try {
    body = (await request.json()) as DatabaseWebhookPayload;
  } catch (error: unknown) {
    console.error("Push webhook: request body was not valid JSON:", error);
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // `JSON.parse` can legally yield `null` or a primitive; reject both so the
  // property accesses below are safe.
  if (body === null || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Only new notifications trigger a push. UPDATE and DELETE are acknowledged
  // with 200 so the sender does not treat them as failures.
  if (body.type !== "INSERT") {
    return NextResponse.json({ skipped: "not_insert" });
  }

  if (!isNotificationRow(body.record)) {
    console.error("Push webhook: payload record failed shape validation:", { record: body.record });
    return NextResponse.json({ error: "Malformed notification record" }, { status: 400 });
  }

  // Narrowed to `NotificationRow` by the type guard above.
  const record = body.record;

  // --- Mute settings --------------------------------------------------------
  // `maybeSingle` returns `null` (not an error) when the user has no settings
  // row yet, which is treated as "nothing muted".
  const { data: settings, error: settingsError } = await supabaseAdmin
    .from("notification_settings")
    .select("muted, muted_types")
    .eq("user_id", record.user_id)
    .maybeSingle();

  if (settingsError) {
    // Fail closed with a 500 rather than guessing: sending to a user who muted
    // notifications is worse than a visible, retryable failure.
    console.error("Push webhook: failed to load notification settings:", { userId: record.user_id, error: settingsError.message });
    return NextResponse.json({ error: "Failed to load notification settings" }, { status: 500 });
  }

  // Global mute.
  if (settings?.muted) {
    await logDelivery({ notification_id: record.id, user_id: record.user_id, status: "skipped_muted", error_detail: "muted_all" });
    return NextResponse.json({ skipped: "muted" });
  }

  // Per-type mute.
  if (settings?.muted_types?.includes(record.type)) {
    await logDelivery({ notification_id: record.id, user_id: record.user_id, status: "skipped_muted", error_detail: `muted_type:${record.type}` });
    return NextResponse.json({ skipped: "type_muted" });
  }

  // --- Subscriptions --------------------------------------------------------
  // One row per device/browser the user has subscribed.
  const { data: subscriptions, error: subsError } = await supabaseAdmin
    .from("push_subscriptions")
    .select("id, endpoint, p256dh, auth")
    .eq("user_id", record.user_id);

  if (subsError) {
    console.error("Push webhook: failed to load subscriptions:", { userId: record.user_id, error: subsError.message });
    return NextResponse.json({ error: "Failed to load subscriptions" }, { status: 500 });
  }

  if (!subscriptions || subscriptions.length === 0) {
    await logDelivery({ notification_id: record.id, user_id: record.user_id, status: "skipped_no_subscription" });
    return NextResponse.json({ skipped: "no subscriptions" });
  }

  // --- Payload --------------------------------------------------------------
  // The JSON contract consumed by the service worker's `push` handler. Changing
  // field names here is a breaking change for already-installed clients.
  const payload = JSON.stringify({
    notificationId: record.id,
    title: record.title,
    body: record.message,
    url: urlForType(record.type),
    type: record.type,
    orderId: record.order_id ?? null,
  });

  // --- Fan-out --------------------------------------------------------------
  // `allSettled` (not `all`) so a failure on one device never rejects the batch
  // or prevents delivery to the others. Results keep the input order, which is
  // what lets us pair `results[i]` with `subscriptions[i]` below.
  // `urgency: "high"` asks the push service to deliver promptly, including to
  // devices in power-saving modes, because these are time-sensitive updates.
  const results = await Promise.allSettled(
    subscriptions.map((sub) =>
      webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        { TTL: PUSH_TTL_SECONDS, urgency: "high", timeout: PUSH_TIMEOUT_MS }
      )
    )
  );

  // --- Result handling ------------------------------------------------------
  // Single pass that both builds the log rows and collects endpoints to purge.
  const deadEndpoints: string[] = [];
  const logRows: DeliveryLogRow[] = results.map((result, i) => {
    const sub = subscriptions[i];
    if (result.status === "fulfilled") {
      return { notification_id: record.id, user_id: record.user_id, endpoint: sub.endpoint, status: "sent" as const, http_status: result.value?.statusCode ?? null };
    }
    // `web-push` rejects with a `WebPushError` carrying `statusCode` and
    // `body`; other failures (DNS, timeout) have neither, hence the optional shape.
    const reason = result.reason as { statusCode?: number; body?: string };
    const statusCode = reason?.statusCode;
    const errorBody = reason?.body;
    if (isDeadSubscription(sub.endpoint, statusCode)) {
      deadEndpoints.push(sub.endpoint);
    }
    return {
      notification_id: record.id,
      user_id: record.user_id,
      endpoint: sub.endpoint,
      status: "failed" as const,
      http_status: statusCode ?? null,
      // Truncated to bound row size; push services can return verbose bodies.
      error_detail: `HTTP ${statusCode ?? "unknown"}: ${errorBody ?? String(result.reason)}`.slice(0, 500),
    };
  });

  // Batched into one insert (instead of `logDelivery` per row) to save
  // round-trips. A failure is logged but must not affect the response, since
  // the pushes have already been sent.
  const { error: logError } = await supabaseAdmin.from("push_delivery_log").insert(logRows);
  if (logError) {
    console.error("Push webhook: failed to write delivery log:", { notificationId: record.id, error: logError.message });
  }

  // Remove subscriptions the push service said are gone so we stop sending to
  // them. Best-effort: if this fails, the next delivery attempt will simply
  // hit the same dead endpoints and try again.
  if (deadEndpoints.length > 0) {
    const { error: cleanupError } = await supabaseAdmin.from("push_subscriptions").delete().in("endpoint", deadEndpoints);
    if (cleanupError) {
      console.error("Push webhook: failed to clean up dead subscriptions:", { count: deadEndpoints.length, error: cleanupError.message });
    }
  }

  // Always 200 once delivery has been attempted, even if every device failed.
  // Returning an error would invite a retry that re-sends to devices that
  // already received the push. `sent` is the number of successful deliveries.
  return NextResponse.json({ sent: results.filter((r) => r.status === "fulfilled").length });
}