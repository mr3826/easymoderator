/**
 * Order & Delivery API Domain
 */

import { httpClient } from '@/shared/lib/http/client';
import type { ApiResponse } from '../types/common';
import type {
  Order,
  OrderItem,
  CreateOrderPayload,
  DeliverySettings,
  CourierBookingPayload,
  CourierBookingResult,
  CourierEligibility,
  ConfirmCourierDestinationPayload,
  CourierDestinationResult,
  OrderWorklistCounts,
  ConnectDeliveryProviderRequest,
  DeliveryProvider,
  DeliveryLocationOption,
  DeliveryProviderStatus,
  PickupLocation,
  PickupLocationPayload,
  ProviderPickupSyncRequest,
  ProviderStoresResult,
  ProviderPickupLinkResult,
  CreateProviderStoreResult,
} from '../types/order';
import type { AxiosResponse } from 'axios';

type ApiEnvelope<T> = ApiResponse<T> | T;

function unwrapApiData<T>(response: AxiosResponse<ApiEnvelope<T>>): T {
  const body = response.data;
  if (body && typeof body === 'object' && 'data' in body) {
    return (body as ApiResponse<T>).data;
  }
  return body as T;
}

function unwrapList<T>(response: AxiosResponse<ApiEnvelope<T[] | Record<string, unknown>>>, key: string): T[] {
  const data = unwrapApiData<T[] | Record<string, unknown>>(response);
  if (Array.isArray(data)) return data as T[];
  if (data && Array.isArray(data[key])) return data[key] as T[];
  return [];
}

/**
 * The backend serialises orders in snake_case (customer_name, order_status,
 * delivery_address …) while the app's `Order` type — and every Orders/Dashboard
 * component — reads camelCase (customerName, status, deliveryAddress). Only the
 * Sequelize timestamps come through as camelCase, so without this mapping the
 * customer name/phone were blank, the status pills/counts were empty, and the
 * Cancel button (which sent `status`) was silently dropped by the API. Normalise
 * every order at the API boundary so the rest of the app gets the shape it expects.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeOrderItem(raw: any): OrderItem {
  return {
    productId: raw?.product_id ?? raw?.productId ?? '',
    productName: raw?.productName ?? raw?.product_name ?? raw?.name ?? raw?.product?.name ?? '',
    quantity: Number(raw?.quantity ?? 1),
    price: Number(raw?.price ?? raw?.product?.price ?? 0),
    // M08 ORD-18/19: the purchase-time variant snapshot (variant id, combined
    // label, structured option pair) — what the customer actually bought, not
    // what the catalog says today. The order.items JSON stores variant_name as
    // "option_name: option_value"; keep it plus the structured pair.
    variantId: raw?.variant_id ?? raw?.variantId ?? null,
    variantName: raw?.variant_name ?? raw?.variantName ?? null,
    optionName: raw?.option_name ?? null,
    optionValue: raw?.option_value ?? null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeOrder(raw: any): Order {
  if (!raw || typeof raw !== 'object') return raw;
  const da = raw.delivery_address;
  const isStructured = da !== null && typeof da === 'object';
  const deliveryAddressStr = isStructured
    ? [da.street_address, da.upazila, da.district, da.division].filter(Boolean).join(', ')
    : (typeof da === 'string' ? da : (raw.deliveryAddress ?? ''));

  return {
    ...raw,
    id: raw.id,
    orderNumber: raw.orderNumber ?? raw.order_number ?? raw.id,
    customerName: raw.customerName ?? raw.customer_name ?? raw.customer?.name ?? raw.customer?.display_name ?? '',
    // FE-08: the only verified link from an order to its conversation is the
    // shop-scoped customer id (flat list column or nested detail object).
    customerId: raw.customerId ?? raw.customer_id ?? raw.customer?.id ?? undefined,
    customerPhone: raw.customerPhone ?? raw.customer_phone ?? raw.customer?.phone ?? '',
    status: raw.status ?? raw.order_status ?? 'draft',
    channel: raw.channel ?? '',
    total: Number(raw.total ?? raw.total_amount ?? 0),
    deliveryAddress: deliveryAddressStr,
    // Keep the structured object only when it really is one, so the detail panel's
    // structured branch is used for manual orders and the plain-text branch for
    // chatbot orders (which store the address as free text).
    delivery_address: isStructured ? da : undefined,
    items: Array.isArray(raw.items) ? raw.items.map(normalizeOrderItem) : [],
    createdAt: raw.createdAt ?? raw.created_at ?? '',
    updatedAt: raw.updatedAt ?? raw.updated_at ?? '',
    payment_status: raw.payment_status ?? raw.paymentStatus,
    payment_method: raw.payment_method ?? raw.paymentMethod,
    note: raw.note ?? '',
  } as Order;
}

/**
 * Get all orders with optional filtering and pagination
 * @param params - Optional query parameters for filtering, pagination, and sorting
 * @returns Promise resolving to array of orders
 * @throws {Error} When order retrieval fails
 * @example
 * ```typescript
 * const orders = await getOrders({ status: 'pending', page: 1, limit: 10 });
 * ```
 */
export async function getOrders(params?: Record<string, unknown>): Promise<Order[]> {
  const response: AxiosResponse<ApiResponse<Order[]>> = await httpClient.get('/api/order', { params });
  return Array.isArray(response.data.data) ? response.data.data.map(normalizeOrder) : [];
}

/**
 * Get worklist chip counts for the shop.
 *
 * The counts come from the same server-side bucket definitions the list
 * filter uses, so a chip can never advertise rows the filtered list cannot
 * return. M08 review M-5: a bucket the server OMITTED stays undefined (the
 * workspace renders '—') — zero-filling a missing fact is exactly the fake
 * zero the honesty doctrine forbids; only the whole-call failure is already
 * handled by the caller (null counts).
 */
export async function getOrderCounts(): Promise<OrderWorklistCounts> {
  const response: AxiosResponse<ApiResponse<Partial<OrderWorklistCounts>>> = await httpClient.get('/api/order/counts');
  const data = response.data?.data ?? {};
  const honest = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    total: honest(data.total),
    to_confirm: honest(data.to_confirm),
    to_pack: honest(data.to_pack),
    booked: honest(data.booked),
    in_transit: honest(data.in_transit),
    needs_action: honest(data.needs_action),
    returned: honest(data.returned),
    delivered: honest(data.delivered),
  } as OrderWorklistCounts;
}

/**
 * Get single order by ID
 * @param orderId - Unique identifier of order to retrieve
 * @returns Promise resolving to order object
 * @throws {Error} When order not found or retrieval fails
 * @example
 * ```typescript
 * const order = await getOrder('order123');
 * console.log(order.status);
 * ```
 */
export async function getOrder(orderId: string): Promise<Order> {
  const response: AxiosResponse<ApiResponse<Order>> = await httpClient.get(`/api/order/${orderId}`);
  return normalizeOrder(response.data.data ?? response.data);
}

/**
 * Create new order
 * @param order - Order data without id, createdAt, and updatedAt
 * @returns Promise resolving to created order object
 * @throws {Error} When order creation fails due to validation or network issues
 * @example
 * ```typescript
 * const newOrder = await createOrder({ 
 *   customer_id: 'cust123', 
 *   items: [{ product_id: 'prod1', quantity: 2 }],
 *   payment_method: 'cod',
 *   total: 199.99 
 * });
 * ```
 */
export async function createOrder(
  order: CreateOrderPayload,
  idempotencyKey?: string,
): Promise<Order> {
  // The manual-order form already sends a snake_case payload the create validator
  // expects, so only the response is normalised back into the app's Order shape.
  const response: AxiosResponse<ApiResponse<Order>> = idempotencyKey
    ? await httpClient.post('/api/order', order, { headers: { 'Idempotency-Key': idempotencyKey } })
    : await httpClient.post('/api/order', order);
  return normalizeOrder(response.data.data);
}

/**
 * Update existing order
 * @param orderId - ID of order to update
 * @param order - Partial order data with fields to update
 * @returns Promise resolving to updated order object
 * @throws {Error} When order update fails due to invalid ID or permissions
 * @example
 * ```typescript
 * const updated = await updateOrder('order123', { status: 'confirmed' });
 * ```
 */
export async function updateOrder(orderId: string, order: Partial<Order>): Promise<Order> {
  // Translate the app's camelCase fields to the backend's contract. The status
  // update buttons (incl. Cancel) send `status`, but the API only accepts
  // `order_status` — sending the wrong key is exactly why Cancel did nothing.
  const body: Record<string, unknown> = {};
  if (order.status !== undefined) body.order_status = order.status;
  if (order.note !== undefined) body.note = order.note;
  if (order.payment_status !== undefined) body.payment_status = order.payment_status;
  if (order.payment_method !== undefined) body.payment_method = order.payment_method;

  const response: AxiosResponse<ApiResponse<Order>> = await httpClient.patch(
    `/api/order/${orderId}`,
    body
  );
  return normalizeOrder(response.data.data);
}

/**
 * Confirm order for processing
 * @param orderId - ID of order to confirm
 * @returns Promise resolving to confirmed order object
 * @throws {Error} When order confirmation fails
 * @example
 * ```typescript
 * const confirmed = await confirmOrder('order123');
 * console.log('Order confirmed:', confirmed.id);
 * ```
 */
export async function confirmOrder(orderId: string): Promise<Order> {
  const response: AxiosResponse<ApiResponse<Order>> = await httpClient.post(
    `/api/order/${orderId}/confirm`
  );
  return normalizeOrder(response.data.data);
}

/**
 * Cancel order with optional reason
 * @param orderId - ID of order to cancel
 * @param reason - Optional reason for cancellation
 * @returns Promise resolving to cancelled order object
 * @throws {Error} When order cancellation fails
 * @example
 * ```typescript
 * const cancelled = await cancelOrder('order123', 'Customer requested');
 * console.log('Order cancelled:', cancelled.status);
 * ```
 */
export async function cancelOrder(orderId: string, reason?: string): Promise<Order> {
  const response: AxiosResponse<ApiResponse<Order>> = await httpClient.post(
    `/api/order/${orderId}/cancel`,
    { reason }
  );
  // Normalise like every other order fn — without this the cancelled order comes
  // back in raw snake_case, leaving the status pill blank and the courier check
  // broken until a manual refresh.
  return normalizeOrder(response.data.data ?? response.data);
}

export interface OrderPageMeta {
  total: number;
  page: number;
  limit: number;
  pages: number;
}

/**
 * M08 ORD-18: paged list with the HONEST server total (data stays the row
 * array on the wire; meta rides alongside). The un-paged getOrders remains for
 * callers that genuinely want one page only.
 */
export async function getOrdersPage(
  params?: Record<string, unknown>,
): Promise<{ rows: Order[]; meta: OrderPageMeta | null }> {
  const response: AxiosResponse<{ data?: unknown[]; meta?: Record<string, unknown> }> =
    await httpClient.get('/api/order', { params });
  const body = response.data ?? {};
  const rawRows = Array.isArray(body.data) ? body.data : [];
  const rows: Order[] = rawRows.map(normalizeOrder);
  // M08 review M-4: no meta from the server means NO fabricated envelope —
  // the workspace hides the footer rather than claiming "page 1 of 1".
  const meta = body.meta;
  if (!meta || !Number.isFinite(Number(meta.total))) return { rows, meta: null };
  const pages = Math.max(1, Number(meta.pages) || 1);
  return {
    rows,
    meta: {
      total: Number(meta.total),
      page: Number(meta.page) || 1,
      limit: Number(meta.limit) || rows.length,
      pages,
    },
  };
}

/**
 * M08 ORD-16: server-authoritative CSV export — full filter parity with the
 * list, 5000-row cap, formula-injection escaped server-side. Triggers a
 * browser download and reports truncation honestly.
 */
export async function downloadOrdersCsv(params?: Record<string, unknown>): Promise<{ truncated: boolean }> {
  const response: AxiosResponse<Blob> = await httpClient.get('/api/order/export', {
    params,
    responseType: 'blob',
  });
  const truncated = String(response.headers?.['x-export-truncated']) === 'true';
  const blob = new Blob([response.data], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `orders-${new Date().toISOString().slice(0, 10)}${truncated ? '-truncated' : ''}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return { truncated };
}

/**
 * M08 ORD-17: controlled amendment — items/qty/variant, amounts, address,
 * payment method (owner). The server reconciles stock through deduction
 * provenance and refuses after courier claim or payment.
 */
export interface OrderAmendment {
  items?: Array<{ product_id: string; variant_id?: string | null; quantity: number }>;
  discount?: number;
  tax?: number;
  delivery_fee?: number;
  payment_method?: string;
  delivery_address?: string | Record<string, unknown>;
  delivery_area?: string;
  customer_phone?: string;
  customer_name?: string;
  note?: string;
}

export async function amendOrder(orderId: string, changes: OrderAmendment): Promise<Order> {
  const response: AxiosResponse<ApiResponse<Order>> = await httpClient.patch(
    `/api/order/${orderId}/amend`,
    changes,
  );
  return normalizeOrder(response.data.data ?? response.data);
}

/**
 * M08 ORD-19: durable activity history for the order detail view.
 */
export interface OrderActivityEvent {
  at: string | null;
  actor: string | null;
  kind: string;
  changes: Record<string, unknown> | null;
}

export async function getOrderActivity(orderId: string): Promise<{ order_id: string; events: OrderActivityEvent[] }> {
  const response: AxiosResponse<ApiResponse<{ order_id: string; events: OrderActivityEvent[] }>> =
    await httpClient.get(`/api/order/${orderId}/activity`);
  const data = response.data?.data ?? { order_id: orderId, events: [] };
  return { order_id: data.order_id, events: Array.isArray(data.events) ? data.events : [] };
}

/**
 * M08 ORD-14: returns workspace — single authoritative lifecycle rows.
 */
export interface ReturnRequestRow {
  orderId: string;
  orderNumber: string | null;
  customerName: string | null;
  customerPhone: string | null;
  orderStatus: string | null;
  total: number | null;
  returnRef: string | null;
  returnReason: string | null;
  returnStatus: string;
  returnRequestedAt: string;
  returnDecidedAt: string | null;
  returnReceivedAt: string | null;
}

/** Merchant records a return request on a delivered order (starts pending_approval). */
export async function initiateReturn(orderId: string, reason?: string): Promise<{ returnRef: string; orderId: string }> {
  const response: AxiosResponse<ApiResponse<{ returnRef: string; orderId: string }>> = await httpClient.post(
    `/api/order/${orderId}/return`,
    { reason },
  );
  return response.data?.data ?? { returnRef: '', orderId };
}

export async function getReturnRequests(
  params?: Record<string, unknown>,
): Promise<{ rows: ReturnRequestRow[]; meta: OrderPageMeta | null }> {
  const response: AxiosResponse<{ data?: unknown[]; meta?: Record<string, unknown> }> = await httpClient.get(
    '/api/order/returns',
    { params },
  );
  const body = response.data ?? {};
  const rows: ReturnRequestRow[] = Array.isArray(body.data) ? (body.data as ReturnRequestRow[]) : [];
  const meta = body.meta;
  if (!meta || !Number.isFinite(Number(meta.total))) return { rows, meta: null };
  return {
    rows,
    meta: {
      total: Number(meta.total),
      page: Number(meta.page) || 1,
      limit: Number(meta.limit) || rows.length,
      pages: Math.max(1, Number(meta.pages) || 1),
    },
  };
}

export async function setReturnStatus(
  orderId: string,
  status: 'approved' | 'rejected' | 'received' | 'refunded',
): Promise<{ orderId: string; returnRef: string | null; returnStatus: string }> {
  const response: AxiosResponse<ApiResponse<{ orderId: string; returnRef: string | null; returnStatus: string }>> =
    await httpClient.patch(`/api/order/${orderId}/return/status`, { status });
  return response.data?.data ?? { orderId, returnRef: null, returnStatus: status };
}

/**
 * Book courier for order delivery
 * @param orderId - ID of order to book courier for
 * @param payload - Courier booking details including service type and address
 * @returns Promise resolving to booking result with tracking info
 * @throws {Error} When courier booking fails
 * @example
 * ```typescript
 * const booking = await bookCourier('order123', { 
 *   service: 'express', 
 *   address: '123 Main St' 
 * });
 * console.log('Tracking:', booking.trackingNumber);
 * ```
 */
export async function bookCourier(
  orderId: string,
  payload: CourierBookingPayload
): Promise<CourierBookingResult> {
  const response: AxiosResponse<ApiResponse<CourierBookingResult>> = await httpClient.post(
    `/api/order/${orderId}/courier`,
    payload
  );
  return response.data.data;
}

/**
 * Record the delivery area the merchant confirmed for one courier.
 *
 * This is the ONLY sanctioned way to set a courier destination — the generic
 * order update now rejects `delivery_location` with a 400. The server re-reads
 * the courier's own directory, stores the ids it confirms per provider, and
 * returns both the updated order and a fresh coverage verdict.
 * @param orderId - ID of the order to set the courier destination for
 * @param payload - Provider plus the directory ids the merchant selected
 */
export async function confirmCourierDestination(
  orderId: string,
  payload: ConfirmCourierDestinationPayload
): Promise<CourierDestinationResult> {
  const response: AxiosResponse<ApiResponse<CourierDestinationResult>> = await httpClient.put(
    `/api/order/${orderId}/courier/destination`,
    payload
  );
  return response.data.data;
}

/**
 * Pre-check whether a courier can deliver to this order's destination.
 * Read-only: nothing is booked, and the server never guesses a verdict.
 * @param orderId - ID of the order to check
 * @param provider - Optional courier to check; defaults to the shop's AI default
 */
export async function getCourierEligibility(
  orderId: string,
  provider?: string
): Promise<CourierEligibility> {
  const response: AxiosResponse<ApiResponse<CourierEligibility>> = await httpClient.get(
    `/api/order/${orderId}/courier/eligibility`,
    { params: provider ? { provider } : undefined }
  );
  return response.data.data;
}

/**
 * Get delivery settings configuration
 * @returns Promise resolving to delivery settings object
 * @throws {Error} When delivery settings cannot be retrieved
 * @example
 * ```typescript
 * const settings = await getDeliverySettings();
 * console.log('Default provider:', settings.defaultProvider);
 * ```
 */
export async function getDeliverySettings(): Promise<DeliverySettings> {
  const response: AxiosResponse<ApiResponse<DeliverySettings>> = await httpClient.get('/api/shop/delivery/settings');
  return response.data.data;
}

/**
 * Connect delivery provider service
 * @param payload - Provider connection details including credentials and settings
 * @returns Promise that resolves when connection completes
 * @throws {Error} When provider connection fails
 * @example
 * ```typescript
 * await connectDeliveryProvider({ 
 *   provider: 'fedex', 
 *   apiKey: 'key123' 
 * });
 * ```
 */
export async function connectDeliveryProvider(
  payload: ConnectDeliveryProviderRequest
): Promise<void> {
  await httpClient.post('/api/shop/delivery/connect', payload);
}

/**
 * Disconnect delivery provider service
 * @param provider - Provider type to disconnect
 * @returns Promise that resolves when disconnection completes
 * @throws {Error} When provider disconnection fails
 * @example
 * ```typescript
 * await disconnectDeliveryProvider('fedex');
 * // Provider disconnected
 * ```
 */
export async function disconnectDeliveryProvider(provider: DeliveryProvider): Promise<void> {
  await httpClient.post('/api/shop/delivery/disconnect', { provider });
}

/**
 * Toggle delivery provider active status
 * @param provider - Provider type to toggle
 * @param isActive - Whether provider should be active
 * @returns Promise that resolves when toggle completes
 * @throws {Error} When provider toggle fails
 * @example
 * ```typescript
 * await toggleDeliveryProvider('fedex', true);
 * // Provider is now active
 * ```
 */
export async function toggleDeliveryProvider(provider: DeliveryProvider, isActive: boolean): Promise<void> {
  await httpClient.post('/api/shop/delivery/toggle', { provider, is_active: isActive });
}

/**
 * Update delivery settings configuration
 * @param settings - Delivery settings including charges, COD options, and pricing
 * @returns Promise that resolves when settings are updated
 * @throws {Error} When delivery settings update fails
 * @example
 * ```typescript
 * await updateDeliverySettings({ 
 *   default_delivery_charge: 10, 
 *   cod_enabled: true 
 * });
 * ```
 */
export async function updateDeliverySettings(settings: {
  default_delivery_charge?: number;
  cod_enabled?: boolean;
  cod_charge?: number;
  non_refundable?: boolean;
  area_pricing?: unknown[];
  weight_tiers?: unknown[];
}): Promise<void> {
  await httpClient.put('/api/shop/delivery/settings', settings);
}

export async function testDeliveryConnection(provider: DeliveryProvider): Promise<void> {
  await httpClient.post('/api/shop/delivery/test', { provider });
}

/** Activate a connected courier after its pickup readiness checks pass. */
export async function activateDeliveryProvider(provider: DeliveryProvider): Promise<DeliveryProviderStatus> {
  const response: AxiosResponse<ApiEnvelope<DeliveryProviderStatus>> = await httpClient.post(
    '/api/shop/delivery/activate',
    { provider },
  );
  return unwrapApiData(response);
}

/** Deactivate a courier and clear any AI-default assignment server-side. */
export async function deactivateDeliveryProvider(provider: DeliveryProvider): Promise<DeliveryProviderStatus> {
  const response: AxiosResponse<ApiEnvelope<DeliveryProviderStatus>> = await httpClient.post(
    '/api/shop/delivery/deactivate',
    { provider },
  );
  return unwrapApiData(response);
}

/** Make one ACTIVE courier the shop's AI default. */
export async function setAiDefaultDeliveryProvider(provider: DeliveryProvider): Promise<DeliveryProviderStatus> {
  const response: AxiosResponse<ApiEnvelope<DeliveryProviderStatus>> = await httpClient.post(
    '/api/shop/delivery/ai-default',
    { provider },
  );
  return unwrapApiData(response);
}

/** List the shop's saved pickup locations. */
export async function getPickupLocations(): Promise<PickupLocation[]> {
  const response: AxiosResponse<ApiEnvelope<PickupLocation[] | { locations?: PickupLocation[] }>> = await httpClient.get(
    '/api/shop/delivery/pickup-locations',
  );
  return unwrapList<PickupLocation>(response, 'locations');
}

/** Create a pickup location for the shop. */
export async function createPickupLocation(payload: PickupLocationPayload): Promise<PickupLocation> {
  const response: AxiosResponse<ApiEnvelope<PickupLocation>> = await httpClient.post(
    '/api/shop/delivery/pickup-locations',
    payload,
  );
  return unwrapApiData(response);
}

/** Update a pickup location. The pickup API accepts the location id in the body. */
export async function updatePickupLocation(
  locationId: string,
  payload: PickupLocationPayload,
): Promise<PickupLocation> {
  const response: AxiosResponse<ApiEnvelope<PickupLocation>> = await httpClient.put(
    '/api/shop/delivery/pickup-locations',
    { ...payload, id: locationId },
  );
  return unwrapApiData(response);
}

/** Sync a saved pickup location into a provider-specific pickup store/mapping. */
export async function syncProviderPickup(
  provider: DeliveryProvider,
  payload: ProviderPickupSyncRequest = {},
): Promise<DeliveryProviderStatus> {
  const response: AxiosResponse<ApiEnvelope<DeliveryProviderStatus>> = await httpClient.post(
    `/api/shop/delivery/${provider}/pickup/sync`,
    payload,
  );
  return unwrapApiData(response);
}

/** Fetch provider-specific area options. */
export async function getProviderAreas(provider: DeliveryProvider): Promise<DeliveryLocationOption[]> {
  const response: AxiosResponse<ApiEnvelope<DeliveryLocationOption[] | { areas?: DeliveryLocationOption[] }>> = await httpClient.get(
    `/api/shop/delivery/${provider}/areas`,
  );
  return unwrapList<DeliveryLocationOption>(response, 'areas');
}

/** Fetch Pathao's city list for the pickup selector. */
export async function getPathaoCities(): Promise<DeliveryLocationOption[]> {
  const response: AxiosResponse<ApiEnvelope<DeliveryLocationOption[] | { cities?: DeliveryLocationOption[] }>> = await httpClient.get(
    '/api/shop/delivery/pathao/cities',
  );
  return unwrapList<DeliveryLocationOption>(response, 'cities');
}

/** Fetch Pathao zones for a selected city. */
export async function getPathaoZones(cityId: string | number): Promise<DeliveryLocationOption[]> {
  const response: AxiosResponse<ApiEnvelope<DeliveryLocationOption[] | { zones?: DeliveryLocationOption[] }>> = await httpClient.get(
    `/api/shop/delivery/pathao/cities/${encodeURIComponent(String(cityId))}/zones`,
  );
  return unwrapList<DeliveryLocationOption>(response, 'zones');
}

/** Fetch Pathao areas for a selected zone. */
export async function getPathaoAreas(zoneId: string | number): Promise<DeliveryLocationOption[]> {
  const response: AxiosResponse<ApiEnvelope<DeliveryLocationOption[] | { areas?: DeliveryLocationOption[] }>> = await httpClient.get(
    `/api/shop/delivery/pathao/zones/${encodeURIComponent(String(zoneId))}/areas`,
  );
  return unwrapList<DeliveryLocationOption>(response, 'areas');
}

// ---------------------------------------------------------------------------
// Delivery Settings redesign (2026-11-25) — pickup-first workspace clients.
// Each maps 1:1 onto a route in EasyMod-backend/src/modules/delivery.
// ---------------------------------------------------------------------------

/** Clear the shop's AI-default courier. DELETE /ai-default is shop-wide; the /:provider form is the same endpoint. */
export async function clearAiDefault(provider?: DeliveryProvider): Promise<DeliveryProviderStatus> {
  const path = provider
    ? `/api/shop/delivery/${provider}/ai-default`
    : '/api/shop/delivery/ai-default';
  const response: AxiosResponse<ApiEnvelope<DeliveryProviderStatus>> = await httpClient.delete(path);
  return unwrapApiData(response);
}

/** PURE READ: lists the courier's existing pickup stores and persists nothing — Import (POST /:provider/stores/sync) owns local rows and the listing cache. */
export async function listProviderStores(provider: DeliveryProvider): Promise<ProviderStoresResult> {
  const response: AxiosResponse<ApiEnvelope<ProviderStoresResult>> = await httpClient.get(
    `/api/shop/delivery/${provider}/stores`,
  );
  return unwrapApiData(response);
}

/** Re-sync (import) provider stores into local pickup rows. Keyed by (shop, provider, store id) — repeated syncs never duplicate. */
export async function importProviderStores(
  provider: DeliveryProvider,
  storeIds?: string[],
): Promise<ProviderStoresResult> {
  const response: AxiosResponse<ApiEnvelope<ProviderStoresResult>> = await httpClient.post(
    `/api/shop/delivery/${provider}/stores/sync`,
    storeIds?.length ? { store_ids: storeIds } : {},
  );
  return unwrapApiData(response);
}

/** Explicitly link an integration to a local pickup location and/or a provider store id. */
export async function setProviderPickup(
  provider: DeliveryProvider,
  payload: {
    pickup_location_id?: string | null;
    store_id?: string;
    provider_pickup_meta?: ProviderPickupSyncRequest['provider_pickup_meta'];
    enabled?: boolean;
  },
): Promise<ProviderPickupLinkResult> {
  const response: AxiosResponse<ApiEnvelope<ProviderPickupLinkResult>> = await httpClient.post(
    `/api/shop/delivery/${provider}/pickup`,
    payload,
  );
  return unwrapApiData(response);
}

/** Merchant-confirmed external provider store creation. UI must show a confirmation dialog first. */
export async function createProviderStore(
  provider: DeliveryProvider,
  payload: {
    name: string;
    address: string;
    contact_name?: string;
    phone?: string;
    city_id?: string | number;
    zone_id?: string | number;
    area_id?: string | number;
    enabled?: boolean;
  },
  confirm: boolean,
): Promise<CreateProviderStoreResult> {
  const response: AxiosResponse<ApiEnvelope<CreateProviderStoreResult>> = await httpClient.post(
    `/api/shop/delivery/${provider}/pickup/store`,
    { ...payload, confirm },
  );
  return unwrapApiData(response);
}

/** Re-resolve a provider mapping for the selected pickup without creating anything externally. */
export async function retryPickupSync(
  provider: DeliveryProvider,
  payload: ProviderPickupSyncRequest = {},
): Promise<ProviderPickupLinkResult> {
  const response: AxiosResponse<ApiEnvelope<ProviderPickupLinkResult>> = await httpClient.post(
    `/api/shop/delivery/${provider}/pickup/sync`,
    payload,
  );
  return unwrapApiData(response);
}

/** Mark a saved pickup location as the shop default. */
export async function setDefaultPickupLocation(locationId: string): Promise<PickupLocation> {
  const response: AxiosResponse<ApiEnvelope<PickupLocation>> = await httpClient.post(
    `/api/shop/delivery/pickup-locations/${encodeURIComponent(locationId)}/default`,
  );
  return unwrapApiData(response);
}

/** Delete a pickup location. Without `confirm` the server answers a 409 confirmation contract when the row is the default or in use. */
export async function deletePickupLocation(
  locationId: string,
  opts: { confirm?: boolean } = {},
): Promise<{ id: string; deleted: boolean; released_providers?: string[] }> {
  const params = opts.confirm ? { confirm: 'true' } : undefined;
  const response: AxiosResponse<ApiEnvelope<{ id: string; deleted: boolean; released_providers?: string[] }>> =
    await httpClient.delete(`/api/shop/delivery/pickup-locations/${encodeURIComponent(locationId)}`, { params });
  return unwrapApiData(response);
}


