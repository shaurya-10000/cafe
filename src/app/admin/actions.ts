// app/admin/actions.ts
//
// Public server-action surface for orders and checkout. A "use server" file
// may only export async functions, so this stays a thin layer: the logic
// lives in plain modules under src/lib/server/orders.
"use server";

import { cancelOrderIfUnpaid } from "@/lib/server/orders/cancel";
import { processCheckout as runCheckout } from "@/lib/server/orders/checkout/processCheckout";
import { setOrderPaymentState } from "@/lib/server/orders/payment";
import { setOrderStatus } from "@/lib/server/orders/status";
import { updateStoreOpenState, type SetStoreOpenResult } from "@/lib/server/store/status";
import { updateStoreCurrencyState, type SetStoreCurrencyResult } from "@/lib/server/store/currency";
import { updateStoreLanguageState, type SetStoreLanguageResult } from "@/lib/server/store/language";
import { updateStoreAnnouncementState, type AnnouncementConfig, type SetAnnouncementResult } from "@/lib/server/store/announcement";
import type {
  ActionOutcome,
  CancelPendingOrderResult,
  ProcessCheckoutInput,
  ProcessCheckoutResult,
} from "@/lib/server/orders/types";

export async function updateOrderStatus(
  orderId: string,
  status: string,
): Promise<ActionOutcome> {
  return setOrderStatus(orderId, status);
}

/** Manually toggles is_paid (admin only; online orders need ledger proof). */
export async function toggleOrderPayment(
  orderId: string,
  isPaid: boolean,
): Promise<ActionOutcome> {
  return setOrderPaymentState(orderId, isPaid);
}

export async function processCheckout(
  data: ProcessCheckoutInput,
): Promise<ProcessCheckoutResult> {
  return runCheckout(data);
}

export async function cancelPendingOrder(
  orderId: string,
): Promise<CancelPendingOrderResult> {
  return cancelOrderIfUnpaid(orderId);
}
export async function setStoreOpen(
  isOpen: boolean,
): Promise<SetStoreOpenResult> {
  return updateStoreOpenState(isOpen);
}
export async function setStoreCurrency(
  currency: string,
): Promise<SetStoreCurrencyResult> {
  return updateStoreCurrencyState(currency);
}
export async function setStoreLanguage(
  language: string,
): Promise<SetStoreLanguageResult> {
  return updateStoreLanguageState(language);
}
export async function setStoreAnnouncement(
  config: AnnouncementConfig,
): Promise<SetAnnouncementResult> {
  return updateStoreAnnouncementState(config);
}