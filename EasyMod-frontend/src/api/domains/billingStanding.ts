/**
 * Billing standing API domain (ADR-0011 C5).
 *
 * The tenant-scoped read for the booking-enforcement predicate: overdue is
 * true only when the backend says so. A malformed or drifted payload throws
 * (fail-closed to a neutral state) — it never renders as "clear" and never as
 * a guessed "overdue". No amounts, no PII: the shape is fixed by the endpoint.
 */

import { useQuery } from "@tanstack/react-query";
import type { AxiosResponse } from "axios";
import { authService } from "@/app/lib/auth";
import { httpClient } from "@/shared/lib/http/client";
import {
  COMMERCIAL_CONTRACT,
  COMMERCIAL_CONTRACT_VERSION,
} from "@/shared/contracts/commercial-contract";
import type { ApiResponse } from "../types/common";

export interface BillingStanding {
  overdue: boolean;
  contractVersion: string;
  dueDays: number;
  payUrl: string;
  claimId: string;
}

function fail(message: string): never {
  throw new Error(`Billing standing payload rejected: ${message}`);
}

export function parseBillingStanding(payload: unknown): BillingStanding {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    fail("payload must be an object");
  }
  const data = payload as Record<string, unknown>;

  if (typeof data.overdue !== "boolean") fail("overdue must be a boolean");
  if (data.contractVersion !== COMMERCIAL_CONTRACT_VERSION) {
    fail("contractVersion does not match the frontend contract mirror");
  }
  if (data.dueDays !== COMMERCIAL_CONTRACT.dueDays || !Number.isInteger(data.dueDays)) {
    fail("dueDays does not match the frozen contract");
  }
  if (typeof data.payUrl !== "string" || data.payUrl.trim().length === 0) {
    fail("payUrl must be a non-empty string");
  }
  if (typeof data.claimId !== "string" || data.claimId.trim().length === 0) {
    fail("claimId must be a non-empty string");
  }

  return {
    overdue: data.overdue,
    contractVersion: data.contractVersion,
    dueDays: data.dueDays,
    payUrl: data.payUrl,
    claimId: data.claimId,
  };
}

export async function getBillingStanding(): Promise<BillingStanding> {
  const response: AxiosResponse<ApiResponse<unknown>> = await httpClient.get(
    "/api/commercial/billing-standing",
  );
  return parseBillingStanding(response.data.data);
}

// Root prefix for every shop's standing query. invalidateQueries with this
// matches all shops (partial key), so a settlement clears the warning at once.
export const BILLING_STANDING_ROOT_KEY = ["billing-standing"] as const;

export function billingStandingQueryKey(shopId: string | null | undefined) {
  return ["billing-standing", shopId] as const;
}

/**
 * Standing for the CURRENT shop, keyed by shop id so a shop switch can never
 * replay the previous shop's answer.
 */
export function useBillingStanding() {
  const shopId = authService.getCurrentShopId();
  return useQuery({
    queryKey: billingStandingQueryKey(shopId),
    queryFn: getBillingStanding,
    enabled: Boolean(shopId),
    staleTime: 30 * 1000,
    retry: 1,
  });
}
