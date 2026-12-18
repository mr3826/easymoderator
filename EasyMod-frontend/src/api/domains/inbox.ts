/**
 * Merchant Action Queue (P+03) API Domain
 * Backend: EasyMod-backend/src/modules/inbox/inbox.routes.js
 *
 * The endpoint answers 409 FEATURE_DISABLED while the shop flag is off, so the
 * domain unwraps that into a first-class result shape instead of an exception —
 * the queue being off is the normal state, not an error.
 */

import { httpClient } from '@/shared/lib/http/client';
import type { AxiosResponse } from 'axios';
import type { ApiResponse } from '../types/common';
import type { InboxActionView, InboxActionsResponse } from '../types/inbox';

export type InboxActionsResult =
  | { featureDisabled: false; data: InboxActionsResponse }
  | { featureDisabled: true };

type MaybeApiError = {
  // NormalizedApiError (what httpClient throws)
  statusCode?: number;
  code?: string;
  // raw axios shape (defensive)
  response?: { status?: number; data?: { error?: { code?: string } } };
};

/** The platform-gate 409: queue not enabled for this shop. */
export function isFeatureDisabled(error: unknown): boolean {
  const e = error as MaybeApiError;
  return (e?.code ?? e?.response?.data?.error?.code) === 'FEATURE_DISABLED';
}

/**
 * M-1: merchant one-click conversion of an AI-prepared cart at the summary
 * step. Human commit path (owner/admin RBAC server-side); 409 codes surface
 * to the caller so the panel can keep the item and show a retry.
 */
export async function convertCheckoutSession(sessionId: string): Promise<void> {
  await httpClient.post(`/api/order-session/${encodeURIComponent(sessionId)}/merchant-convert`, {});
}

export interface InboxAssistedOrderPayload {
  customer_id?: string;
  conversation_id: string;
  meta_channel_id?: string | null;
  channel: string;
  customer_name: string;
  customer_phone: string;
  delivery_address: string;
  delivery_fee: number;
  payment_method: 'COD' | 'bkash' | 'nagad';
  note?: string;
  items: Array<{
    product_id: string;
    variant_id?: string;
    quantity: number;
    price: number;
  }>;
}

export interface InboxAssistedOrderResult {
  id: string;
  order_number?: string;
  orderNumber?: string;
  total?: number;
}

/**
 * M05 INB-12: submit an assisted order from inside Inbox directly to the
 * authoritative M08 order engine (`POST /api/order`) with idempotency.
 */
export async function createInboxAssistedOrder(
  payload: InboxAssistedOrderPayload,
  idempotencyKey: string,
): Promise<InboxAssistedOrderResult> {
  const response: AxiosResponse<ApiResponse<InboxAssistedOrderResult>> = await httpClient.post(
    '/api/order',
    payload,
    {
      headers: { 'Idempotency-Key': idempotencyKey },
      __noRetry: true,
    },
  );
  return response.data.data;
}

export async function getInboxActions(view: InboxActionView = 'attention'): Promise<InboxActionsResult> {
  try {
    const response: AxiosResponse<ApiResponse<InboxActionsResponse>> = await httpClient.get(
      '/api/inbox/actions',
      { params: { view } },
    );
    return { featureDisabled: false, data: response.data.data };
  } catch (error) {
    if (isFeatureDisabled(error)) return { featureDisabled: true };
    throw error;
  }
}
