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
