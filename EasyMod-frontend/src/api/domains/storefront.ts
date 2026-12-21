import { httpClient } from "@/shared/lib/http/client";
import type { ApiResponse } from "../types/common";

export interface StorefrontSettings {
  /** null restores the merchant's area/zone pricing (M12 D8 flat-fee toggle). */
  delivery_fee: number | string | null;
  delivery_note: string;
  [key: string]: unknown;
}

export interface StorefrontSelectedProduct {
  product_id: string;
  variant_ids: string[];
}

export interface StorefrontManageRecord {
  id?: string;
  slug: string;
  title: string;
  description?: string | null;
  logo_url?: string | null;
  settings?: StorefrontSettings;
  selected_products?: StorefrontSelectedProduct[];
  is_published?: boolean;
  published?: boolean;
  published_at?: string | null;
  status?: string;
}

export interface StorefrontDetails {
  slug: string;
  title: string;
  description: string | null;
  logo_url: string | null;
  settings: {
    delivery_fee: number | null;
    delivery_fee_mode?: "merchant_zones" | "flat";
    delivery_note: string | null;
  };
}

export interface StorefrontQuoteLine {
  product_id: string;
  variant_id: string | null;
  name: string | null;
  name_bn: string | null;
  option_name: string | null;
  option_value: string | null;
  quantity: number;
  unit_price: number;
  line_total: number;
  available: boolean | null;
}

export interface StorefrontQuote {
  items: StorefrontQuoteLine[];
  subtotal: number;
  delivery_fee: number;
  delivery_zone: string | null;
  delivery_source: string;
  total: number;
  currency: "BDT";
}

export interface StorefrontMessagingHandoff {
  available: boolean;
  mme_url?: string;
  page_name?: string;
}

export interface StorefrontReceiptSummary {
  items: Array<{
    name: string | null;
    name_bn?: string | null;
    option_name: string | null;
    option_value: string | null;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  subtotal: number;
  delivery_fee: number;
  delivery_zone: string | null;
  total: number;
  currency: string;
}

export interface StorefrontReceiptView {
  order_number: string;
  placed_at: string;
  order_status: string;
  payment_status: string;
  payment_method: "COD";
  fulfillment_status: string;
  store_title: string | null;
  items: StorefrontReceiptSummary["items"];
  subtotal: number;
  delivery_fee: number;
  total: number;
  currency: string;
  assistance: StorefrontMessagingHandoff;
}

export interface StorefrontVariant {
  id: string;
  option_name: string;
  option_value: string;
  price: number | string;
  /** Per-row stock truth: true/false when the shop tracks quantity, null = unknown. */
  available?: boolean | null;
}

export interface StorefrontPublicProduct {
  id: string;
  product_id?: string;
  name?: string;
  name_en?: string;
  name_bn?: string;
  description?: string | null;
  description_en?: string | null;
  description_bn?: string | null;
  price?: number | string;
  product_price?: number | string;
  image_url?: string | null;
  images?: string[];
  variants?: StorefrontVariant[];
  available?: boolean | null;
  option_name?: string;
  option_value?: string;
  status?: string;
  is_active?: boolean;
}

export interface StorefrontCheckoutAddress {
  division?: string;
  district: string;
  upazila?: string;
  area: string;
  street_address: string;
  zone?: string;
}

export interface StorefrontCheckoutItem {
  product_id: string;
  variant_id?: string;
  quantity: number;
}

export interface StorefrontCheckoutPayload {
  customer_name: string;
  customer_phone: string;
  delivery_address: StorefrontCheckoutAddress;
  consent: true;
  items: StorefrontCheckoutItem[];
  campaign_ref?: string;
  ctx?: string;
  /** Last server-quoted total the buyer explicitly confirmed (COS-06 drift). */
  expected_total?: number;
}

export interface StorefrontCheckoutResult {
  order_number: string;
  total: number;
  payment_status: "unpaid";
  order_status: "confirmed";
  payment_method: "COD";
  receipt_token: string | null;
  receipt_path: string | null;
  summary: StorefrontReceiptSummary;
}

function unwrap<T>(body: ApiResponse<T> | T): T {
  if (body !== null && typeof body === "object" && "data" in body) {
    return (body as ApiResponse<T>).data;
  }
  return body as T;
}

/** Task 7: a 200 that the server itself marked failed must not flatten into
 *  null absence at this boundary — null would read downstream as "no store
 *  yet" and offer Create on an unverified state (S08/S11). */
function storefrontEnvelopeError(message: string, code?: string): Error & { code?: string } {
  const error = new Error(message) as Error & { code?: string };
  if (code) error.code = code;
  return error;
}

export async function getStorefrontManage(): Promise<StorefrontManageRecord | null> {
  const response = await httpClient.get<ApiResponse<StorefrontManageRecord | null> | StorefrontManageRecord | null>(
    "/api/storefront/manage",
  );
  const body = response.data as ApiResponse<StorefrontManageRecord | null> | StorefrontManageRecord | null;
  if (body !== null && typeof body === "object") {
    const success = (body as { success?: unknown }).success;
    if (success === false) {
      const detail = (body as { error?: { code?: string; message?: string }; message?: string }).error;
      throw storefrontEnvelopeError(
        detail?.message ?? (body as { message?: string }).message ?? "Storefront management read failed.",
        detail?.code,
      );
    }
    // success === true must actually carry the data property; an envelope
    // without it is malformed, and "unknown" is not "no store".
    if (success === true && !("data" in body)) {
      throw storefrontEnvelopeError("Malformed storefront management response: success envelope without data.");
    }
  }
  const record = unwrap(body);
  if (record === undefined) return null;
  if (record !== null && (typeof record !== "object" || Array.isArray(record))) {
    throw storefrontEnvelopeError("Malformed storefront management response: record is not an object.");
  }
  return record as StorefrontManageRecord | null;
}

export async function createStorefront(payload: {
  title: string;
  slug?: string;
  description?: string;
  logo_url?: string;
}): Promise<void> {
  await httpClient.post("/api/storefront/manage", payload);
}

export async function updateStorefront(payload: {
  title: string;
  slug?: string;
  description?: string;
  logo_url?: string;
}): Promise<void> {
  await httpClient.patch("/api/storefront/manage", payload);
}

export async function updateStorefrontSettings(payload: {
  delivery_fee: number | null;
  delivery_note: string;
}): Promise<void> {
  await httpClient.put("/api/storefront/manage/settings", payload);
}

export async function updateStorefrontProducts(payload: {
  selected_products: StorefrontSelectedProduct[];
}): Promise<void> {
  await httpClient.put("/api/storefront/manage/products", payload);
}

export async function publishStorefront(): Promise<void> {
  await httpClient.post("/api/storefront/manage/publish");
}

export async function unpublishStorefront(): Promise<void> {
  await httpClient.post("/api/storefront/manage/unpublish");
}

export async function getPublicStorefront(slug: string): Promise<StorefrontDetails> {
  const response = await httpClient.get<ApiResponse<StorefrontDetails> | StorefrontDetails>(
    `/api/storefront/public/${encodeURIComponent(slug)}`,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function getPublicStorefrontProducts(slug: string): Promise<StorefrontPublicProduct[]> {
  const response = await httpClient.get<ApiResponse<StorefrontPublicProduct[]> | StorefrontPublicProduct[]>(
    `/api/storefront/public/${encodeURIComponent(slug)}/products`,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function createStorefrontCheckout(
  slug: string,
  payload: StorefrontCheckoutPayload,
  idempotencyKey: string,
): Promise<StorefrontCheckoutResult> {
  const response = await httpClient.post<
    ApiResponse<StorefrontCheckoutResult> | StorefrontCheckoutResult
  >(
    `/api/storefront/public/${encodeURIComponent(slug)}/checkout`,
    payload,
    httpClient.skipShopIdConfig({ headers: { "Idempotency-Key": idempotencyKey }, __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function createStorefrontQuote(
  slug: string,
  payload: { items: StorefrontCheckoutItem[]; delivery_address?: Partial<StorefrontCheckoutAddress> },
): Promise<StorefrontQuote> {
  const response = await httpClient.post<ApiResponse<StorefrontQuote> | StorefrontQuote>(
    `/api/storefront/public/${encodeURIComponent(slug)}/quote`,
    payload,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function getStorefrontMessagingHandoff(
  slug: string,
  ctxCode?: string | null,
): Promise<StorefrontMessagingHandoff> {
  const query = ctxCode ? `?ctx=${encodeURIComponent(ctxCode)}` : "";
  const response = await httpClient.get<ApiResponse<StorefrontMessagingHandoff> | StorefrontMessagingHandoff>(
    `/api/storefront/public/${encodeURIComponent(slug)}/handoff${query}`,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function resolveStorefrontHandoffContext(
  slug: string,
  code: string,
): Promise<{ restored: boolean }> {
  const response = await httpClient.get<
    ApiResponse<{ restored: boolean }> | { restored: boolean }
  >(
    `/api/storefront/public/${encodeURIComponent(slug)}/handoff/${encodeURIComponent(code)}`,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function getStorefrontReceipt(token: string): Promise<StorefrontReceiptView> {
  const response = await httpClient.get<ApiResponse<StorefrontReceiptView> | StorefrontReceiptView>(
    `/api/storefront/public/receipt/${encodeURIComponent(token)}`,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function recordStorefrontJourneyEvents(
  slug: string,
  payload: {
    session_id: string;
    campaign_ref?: string;
    events: Array<{ name: string; product_id?: string; variant_id?: string; position?: number }>;
  },
): Promise<void> {
  await httpClient.post(
    `/api/storefront/public/${encodeURIComponent(slug)}/events`,
    payload,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
}

export interface StorefrontCampaignStats {
  campaign_ref: string;
  orders: number;
  delivered_orders: number;
  delivered_revenue_bdt: number;
}

export interface StorefrontMerchantStats {
  days: number;
  since: string;
  visits: number;
  add_to_carts: number;
  handoff_copies: number;
  orders: number;
  unique_customers: number;
  delivered_orders: number;
  delivered_revenue_bdt: number;
  campaign_refs: string[];
  /** M12 D12: per-campaign breakdown from committed order metadata. */
  campaigns?: StorefrontCampaignStats[];
}

export async function getStorefrontStats(days = 7): Promise<StorefrontMerchantStats> {
  const response = await httpClient.get<ApiResponse<StorefrontMerchantStats> | StorefrontMerchantStats>(
    `/api/storefront/manage/stats?days=${encodeURIComponent(days)}`,
  );
  return unwrap(response.data);
}

/**
 * M12 D3b: recover a committed checkout by its idempotency key after a reload
 * or lost response. The key is the capability; the server binds it to the slug's
 * shop and resolves the committed order even after unpublish. 404 when unknown.
 */
export async function getStorefrontCheckoutStatus(
  slug: string,
  key: string,
): Promise<StorefrontCheckoutResult> {
  const response = await httpClient.get<
    ApiResponse<StorefrontCheckoutResult> | StorefrontCheckoutResult
  >(
    `/api/storefront/public/${encodeURIComponent(slug)}/checkout-status/${encodeURIComponent(key)}`,
    httpClient.skipShopIdConfig({ __skipGlobalErrorToast: true }),
  );
  return unwrap(response.data);
}

export async function createStorefrontHandoffRef(conversationId: string): Promise<{ code: string; expires_at: string }> {
  const response = await httpClient.post<
    ApiResponse<{ code: string; expires_at: string }> | { code: string; expires_at: string }
  >("/api/storefront/manage/handoff-refs", { conversation_id: conversationId });
  return unwrap(response.data);
}
