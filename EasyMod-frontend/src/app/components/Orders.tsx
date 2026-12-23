import { useState, useEffect, useMemo, useRef } from "react";
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Loader2, Package as PackageIcon, XCircle, Plus, Search, Download, RotateCcw, X, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/api";
import { getErrorMessage } from "@shared/lib/http/errors";
import type { Order, DeliveryAddress, OrderWorklistBucket, OrderWorklistCounts } from "@/api/types/order";
import type { Product } from "@/api/types/product";
import bdGeography from '../../data/bd-geography.json';
import CourierBookingModal from './CourierBookingModal';
import { BDPhoneInput } from '@/shared/components/BDPhoneInput';
import { OrderRow, OrderTableRow } from './orders/OrderRow';
import { orderChannelLabel } from './orders/orderChannelLabel';
import OrderConfidencePanel from './orders/OrderConfidencePanel';
import ContextualEntityLink from './merchant-workspace/ContextualEntityLink';
import { ShopRole, UserRole } from '@/shared/lib/rbac/types';
import { useUserPermissions } from '@/shared/lib/rbac/useUserPermissions';
import { MotionConfig } from 'motion/react';
import { EmButton } from './dashboard/EmButton';
import { PageHeader } from './dashboard/PageHeader';
import { useDialogFocus } from './inbox/useDialogFocus';

// Worklist chips. The keys mirror the backend bucket module — the server owns
// the predicates, so a chip click sends the same key the counters were built
// from and the two can never disagree.
const WORKLIST_BUCKETS: Array<{ key: OrderWorklistBucket; labelKey: string }> = [
  { key: 'to_confirm', labelKey: 'orders.buckets.toConfirm' },
  { key: 'to_pack', labelKey: 'orders.buckets.toPack' },
  { key: 'booked', labelKey: 'orders.buckets.booked' },
  { key: 'in_transit', labelKey: 'orders.buckets.inTransit' },
  { key: 'needs_action', labelKey: 'orders.buckets.needsAction' },
  { key: 'returned', labelKey: 'orders.buckets.returned' },
  { key: 'delivered', labelKey: 'orders.buckets.delivered' },
];

// WP-03: the originating conversation's authoritative channel (backend
// conversation.validator.js vocabulary) mapped onto the order-create form's
// channel vocabulary. 'web' conversations are attributed as 'webchat' orders.
// Values outside this map are ignored — channel is NEVER inferred from the
// mere presence of a conversation/channel id (the old Messenger hardcode).
// A Map (not a plain object) so prototype-chain keys like '__proto__' or
// 'constructor' from a hand-crafted URL fail closed to undefined (A3 review).
const CONVERSATION_TO_ORDER_CHANNEL = new Map<string, string>([
  ['messenger', 'messenger'],
  ['facebook', 'facebook'],
  ['telegram', 'telegram'],
  ['web', 'webchat'],
  ['webchat', 'webchat'],
]);

// M08 ORD-14: return lifecycle tones — pending approval is a warning, the
// decision states are neutral/positive, rejected is muted, received green.
const RETURN_STATUS_TONE: Record<string, string> = {
  pending_approval: 'bg-em-warning-100 text-em-warning-700',
  approved: 'bg-em-info-100 text-em-info-700',
  received: 'bg-em-success-100 text-em-success-700',
  rejected: 'bg-em-bg-muted text-em-text-secondary',
};

const statusColors = {
  draft: 'bg-em-bg-muted text-em-text-secondary',
  pending: 'bg-em-warning-100 text-em-warning-700',
  confirmed: 'bg-em-info-100 text-em-info-700',
  processing: 'bg-em-warning-100 text-em-warning-700',
  completed: 'bg-em-success-100 text-em-success-700',
  delivered: 'bg-em-success-100 text-em-success-700',
  cancelled: 'bg-em-danger-100 text-em-danger-700',
};

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none';

interface OrderItem {
  productId: string;
  productName: string;
  quantity: number;
  price: number;
  sku?: string;
}

interface ManualOrder {
  customerId?: string;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  division: string;
  district: string;
  upazila: string;
  /**
   * Delivery area/thana the courier's destination extraction reads first.
   * Prefilled from (and kept in sync with) upazila until the merchant types
   * their own value — `areaTouched` records that manual override.
   */
  area: string;
  areaTouched: boolean;
  streetAddress: string;
  channel: string;
  items: OrderItem[];
  discount: number;
  tax: number;
  delivery: number;
  payment: string;
  paymentMethod: string;
  notes: string;
  source: 'manual';
  createdBy: 'user';
}

const deriveZone = (divisionId: string, districtId: string): DeliveryAddress['zone'] => {
  if (divisionId === 'dhaka' && districtId === 'dhaka_city') return 'inside_dhaka';
  if (divisionId === 'dhaka') return 'sub_dhaka';
  return 'outside_dhaka';
};

export default function Orders() {
  const { t, i18n } = useTranslation();
  const { hasShopRole, hasRole } = useUserPermissions();
  const canCorrectPaymentMethod = hasShopRole(ShopRole.OWNER) || hasRole(UserRole.ADMIN);
  const navigate = useNavigate();
  const [orders, setOrders] = useState<Order[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [isCreating, setIsCreating] = useState(false);
  const [appliedSearchQuery, setAppliedSearchQuery] = useState('');
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [orderStatusFilter, setOrderStatusFilter] = useState<string>('all');
  const [fulfillmentStatusFilter, setFulfillmentStatusFilter] = useState<string>('all');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [deliveryBucket, setDeliveryBucket] = useState<'all' | OrderWorklistBucket>('all');
  // Shop-wide chip counts. Null until the first response; a failed fetch leaves
  // them as dashes rather than inventing zeros.
  const [worklistCounts, setWorklistCounts] = useState<OrderWorklistCounts | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const createOrderRetryKeysRef = useRef(new Map<string, string>());
  const prefillLookupRef = useRef(0);
  const returnsDialogRef = useRef<HTMLDivElement | null>(null);
  const [showCreateOrder, setShowCreateOrder] = useState(false);
  const [paymentMethodChoices, setPaymentMethodChoices] = useState<string[]>(['cod']);
  const [paymentMethodsLoadFailed, setPaymentMethodsLoadFailed] = useState(false);
  const [paymentMethodsRetry, setPaymentMethodsRetry] = useState(0);
  const [paymentMethodCorrection, setPaymentMethodCorrection] = useState('');
  const [paymentMethodCorrectionUnavailable, setPaymentMethodCorrectionUnavailable] = useState(false);
  const [isUpdatingPaymentMethod, setIsUpdatingPaymentMethod] = useState(false);
  // M08 ORD-18: server pagination authority — the workspace lists what the
  // server says exists (honest total), not a silent first-100 page.
  const [page, setPage] = useState(1);
  const [pageMeta, setPageMeta] = useState<{ total: number; page: number; limit: number; pages: number } | null>(null);
  // M08 ORD-14/17/19: returns workspace, amendment editor, activity feed.
  const [showReturns, setShowReturns] = useState(false);
  useDialogFocus(returnsDialogRef, showReturns);
  const [returnRequests, setReturnRequests] = useState<Awaited<ReturnType<typeof apiClient.getReturnRequests>>['rows'] | null>(null);
  const [returnsMeta, setReturnsMeta] = useState<{ total: number; page: number; limit: number; pages: number } | null>(null);
  const [returnsPage, setReturnsPage] = useState(1);
  const [returnsLoadFailed, setReturnsLoadFailed] = useState(false);
  const [amendOpen, setAmendOpen] = useState(false);
  const [amendDraft, setAmendDraft] = useState<{ items: Array<{ product_id: string; variant_id: string | null; name: string; quantity: number }>; discount: string; note: string } | null>(null);
  const [isAmending, setIsAmending] = useState(false);
  const [activityEvents, setActivityEvents] = useState<Awaited<ReturnType<typeof apiClient.getOrderActivity>>['events'] | null>(null);
  const [activityFailed, setActivityFailed] = useState(false);
  // m-14: bump after an amendment so the merchant sees the event they created.
  const [activityRefresh, setActivityRefresh] = useState(0);
  const [detailNote, setDetailNote] = useState('');
  const [conversationSnippets, setConversationSnippets] = useState<string[]>([]);
  // FE-08: id of the conversation that VERIFIEDLY belongs to this order's
  // customer (null = no safe link → honest unavailable state, never a guess).
  const [linkedConversationId, setLinkedConversationId] = useState<string | null>(null);
  // Bug #14: inline product search — no separate modal needed
  const [productSearchQuery, setProductSearchQuery] = useState('');
  const [showCourierModal, setShowCourierModal] = useState(false);
  // Refresh confidence after order/payment changes and courier attempts.
  const [confidenceRefresh, setConfidenceRefresh] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const [deepLinkError, setDeepLinkError] = useState(false);
  const [deepLinkRetry, setDeepLinkRetry] = useState(0);
  const createModalRef = useRef<HTMLDivElement>(null);
  useDialogFocus(createModalRef, showCreateOrder);

  useEffect(() => {
    let cancelled = false;
    setPaymentMethodsLoadFailed(false);
    apiClient.getPaymentConfig()
      .then((response) => {
        if (cancelled) return;
        if (!response.success || !Array.isArray(response.data)) throw new Error('Payment methods unavailable');
        const enabledMethods = response.data
          .filter((config) => config.is_enabled && typeof config.gateway === 'string' && config.gateway.trim())
          .map((config) => config.gateway.trim().toLowerCase());
        setPaymentMethodChoices([...new Set(['cod', ...enabledMethods])]);
      })
      .catch(() => {
        if (cancelled) return;
        setPaymentMethodChoices(['cod']);
        setPaymentMethodsLoadFailed(true);
      });
    return () => { cancelled = true; };
  }, [paymentMethodsRetry]);

  useEffect(() => {
    setPaymentMethodCorrection('');
    setPaymentMethodCorrectionUnavailable(false);
  }, [selectedOrder?.id]);

  // Deep link (/orders?orderId=…) from notifications and Customer 360: open that order.
  useEffect(() => {
    const orderId = searchParams.get('orderId');
    if (!orderId) {
      setDeepLinkError(false);
      return;
    }
    let cancelled = false;
    setDeepLinkError(false);
    apiClient.getOrder(orderId)
      .then((order) => {
        if (cancelled) return;
        if (!order?.id) {
          setDeepLinkError(true);
          return;
        }
        setSelectedOrder(order);
        const next = new URLSearchParams(searchParams);
        next.delete('orderId');
        setSearchParams(next, { replace: true });
      })
      .catch(() => { if (!cancelled) setDeepLinkError(true); });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.get('orderId'), deepLinkRetry]);

  // Deep link (/orders?search=…) from a customer profile: the server-backed
  // search covers order number, customer name, and phone.
  useEffect(() => {
    const q = searchParams.get('search');
    if (q) setSearchQuery(q);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Deep link (/orders?bucket=…&payment=…) from dashboard aggregates: seed the
  // existing worklist bucket / payment filters fail-closed (unknown values keep
  // the default 'all'). The server owns the bucket predicates + Joi whitelist;
  // this only selects the matching client filter. Params stay in the URL so the
  // filtered view is shareable/refresh-stable (same as the search deep link).
  useEffect(() => {
    const bucket = searchParams.get('bucket');
    if (bucket && WORKLIST_BUCKETS.some((b) => b.key === bucket)) {
      setDeliveryBucket(bucket as OrderWorklistBucket);
    }
    const payment = searchParams.get('payment');
    if (payment && ['pending', 'paid', 'unpaid', 'partially_paid', 'refunded'].includes(payment)) {
      setPaymentStatusFilter(payment);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Prefill & open manual create modal when launched from Inbox CustomerContextPanel
  // (/orders?create=1&customerId=...&conversationId=...&channelId=...&channel=...).
  // WP-03: the order's channel comes from the conversation's authoritative
  // `channel` param — never guessed from conversationId/channelId presence.
  // Recipient details are loaded server-side by opaque customerId; legacy query
  // name/phone params are stripped and never trusted.
  useEffect(() => {
    if (searchParams.get('create') !== '1') return;
    const customerId = searchParams.get('customerId')?.trim() || '';
    const channelParam = searchParams.get('channel')?.trim().toLowerCase() || '';
    const conversationChannel = CONVERSATION_TO_ORDER_CHANNEL.get(channelParam);
    setManualOrder((prev) => {
      const switchingCustomer = Boolean(customerId) && prev.customerId !== customerId;
      return {
        ...prev,
        ...(customerId ? { customerId } : {}),
        ...(switchingCustomer ? { customerName: '', customerPhone: '' } : {}),
        channel: conversationChannel ?? prev.channel,
      };
    });
    setShowCreateOrder(true);
    const next = new URLSearchParams(searchParams);
    for (const key of ['create', 'customerId', 'customerName', 'customerPhone', 'conversationId', 'channelId', 'channel']) {
      next.delete(key);
    }
    setSearchParams(next, { replace: true });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(customerId)) return;
    const lookupId = ++prefillLookupRef.current;
    apiClient.getCustomer(customerId)
      .then((customer) => {
        if (prefillLookupRef.current !== lookupId || !customer) return;
        const serverName = typeof customer.name === 'string' ? customer.name.trim() : '';
        const serverPhone = typeof customer.phone === 'string'
          ? customer.phone.trim()
          : (typeof customer.number === 'string' ? customer.number.trim() : '');
        setManualOrder((prev) => {
          if (prev.customerId !== customerId) return prev;
          return {
            ...prev,
            customerName: prev.customerName || serverName,
            customerPhone: prev.customerPhone || serverPhone,
          };
        });
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Keep the URL shareable/back-navigable with the applied query.
  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    if (appliedSearchQuery) next.set('search', appliedSearchQuery);
    else next.delete('search');
    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedSearchQuery]);

  const currencyFormatter = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language === 'bn' ? 'bn-BD' : 'en-US', {
        style: 'currency',
        currency: 'BDT',
        minimumFractionDigits: 2,
      }),
    [i18n.language]
  );

  const formatCurrency = (value: number) => currencyFormatter.format(Number(value || 0));
  const formatDate = (value: string) => new Date(value).toLocaleString(i18n.language === 'bn' ? 'bn-BD' : 'en-US');
  // M08 ORD-18: counts render with Bengali numerals under the bn locale — the
  // same Intl authority the currency formatter uses, no Latin digits in Bangla copy.
  const formatCount = (value: number) => new Intl.NumberFormat(i18n.language === 'bn' ? 'bn-BD' : 'en-US').format(Number(value) || 0);
  const paymentMethodLabel = (gateway: string) => {
    const labels: Record<string, string> = {
      cod: t('orders.paymentMethod.cod'),
      'self-mfs': t('orders.paymentMethod.selfMfs'),
      bkash: t('orders.paymentMethod.bkash'),
      nagad: t('orders.paymentMethod.nagad'),
      rocket: t('orders.paymentMethod.rocket'),
    };
    return labels[gateway.toLowerCase()] || gateway;
  };
  const selectedDeliveryStatus = selectedOrder?.delivery_status?.trim().toLowerCase();
  const paymentReconciliation = selectedOrder?.metadata?.payment_reconciliation;
  const showPaymentReconciliation = paymentReconciliation?.required === true;
  const reconciliationWarningKey = paymentReconciliation?.code === 'COD_COURIER_COLLECTION_REVIEW_REQUIRED'
    ? 'cod'
    : paymentReconciliation?.code === 'PAYMENT_VERIFIED_AFTER_COURIER_CLAIM'
      ? 'verifiedPayment'
      : paymentReconciliation?.code === 'PAYMENT_VERIFIED_AFTER_TERMINAL_ORDER_STATE'
        ? 'terminalOrder'
        : 'unknown';
  const selectedOrderHasCourierRecord = Boolean(
    selectedOrder?.delivery_tracking_code
    || selectedOrder?.delivery_consignment_id
    || selectedOrder?.delivery_dispatched_at
    || (selectedDeliveryStatus && !['unfulfilled', 'not_booked'].includes(selectedDeliveryStatus))
  );

  const resolveDateRange = (value: string): { start_date?: string; end_date?: string } => {
    const now = new Date();

    if (value === 'today') {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      return { start_date: start.toISOString(), end_date: now.toISOString() };
    }

    if (value === 'last7days') {
      const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      return { start_date: start.toISOString(), end_date: now.toISOString() };
    }

    if (value === 'last30days') {
      const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      return { start_date: start.toISOString(), end_date: now.toISOString() };
    }

    return {};
  };

  // Manual order form state
  const [manualOrder, setManualOrder] = useState<ManualOrder>({
    customerId: '',
    customerName: '',
    customerPhone: '',
    deliveryAddress: '',
    division: '',
    district: '',
    upazila: '',
    area: '',
    areaTouched: false,
    streetAddress: '',
    channel: 'manual',
    items: [],
    discount: 0,
    tax: 0,
    delivery: 0,
    payment: 'pending',
    paymentMethod: '',
    notes: '',
    source: 'manual',
    createdBy: 'user',
  });

  // Products only need to load once — they don't change with order filters
  useEffect(() => {
    apiClient.getProducts()
      .then(setProducts)
      .catch((err: unknown) => console.error('Products load failed:', err));
  }, []);

  // Debounce search input so we don't fire an API call on every keystroke
  useEffect(() => {
    setIsLoading(true);
    const timer = setTimeout(() => setAppliedSearchQuery(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // M08 ORD-18: any filter change starts over at page 1 (the server total
  // belongs to the NEW filter — stale pages of an old result set never show).
  useEffect(() => {
    setPage(1);
  }, [dateFilter, appliedSearchQuery, orderStatusFilter, fulfillmentStatusFilter, paymentStatusFilter, deliveryBucket]);

  // Fetch orders whenever filters, debounced search, or the page change
  useEffect(() => {
    const controller = new AbortController();
    const fetchOrders = async () => {
      try {
        setIsLoading(true);
        setLoadError(false);
        setOrders([]);
        const dateRange = resolveDateRange(dateFilter);
        const fetched = await apiClient.getOrdersPage({
          search: appliedSearchQuery || undefined,
          ...dateRange,
          order_status: orderStatusFilter === 'all' ? undefined : orderStatusFilter,
          payment_status: paymentStatusFilter === 'all' ? undefined : paymentStatusFilter,
          fulfillment_status: fulfillmentStatusFilter === 'all' ? undefined : fulfillmentStatusFilter,
          delivery_bucket: deliveryBucket === 'all' ? undefined : deliveryBucket,
          page,
          limit: 20,
        });
        if (!controller.signal.aborted) {
          setOrders(fetched.rows);
          setPageMeta(fetched.meta);
        }
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        setOrders([]);
        setPageMeta(null);
        setLoadError(true);
        toast.error(getErrorMessage(err, t('orders.errors.loadFailed')));
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    };
    fetchOrders();
    return () => controller.abort();
  }, [dateFilter, appliedSearchQuery, orderStatusFilter, fulfillmentStatusFilter, paymentStatusFilter, deliveryBucket, page, retryCount]);

  // Chip counts are shop-wide, so they do not depend on the active filters —
  // they refresh when the underlying data changes, not when a chip is clicked.
  useEffect(() => {
    let cancelled = false;
    apiClient.getOrderCounts()
      .then((counts) => { if (!cancelled) setWorklistCounts(counts); })
      .catch(() => { if (!cancelled) setWorklistCounts(null); });
    return () => { cancelled = true; };
  }, [retryCount, confidenceRefresh]);

  // FE-08: resolve the chat snippet ONLY through the verified shop-scoped
  // customer id (backend GET /api/conversation already filters customer_id
  // inside the caller's own shop scope). The previous name search was worse
  // than it looked: the list endpoint ignores `search`, so this used to show
  // whatever conversation was most recently ACTIVE — possibly another
  // customer's. No customerId (manual orders) or no matching thread now
  // renders the honest "no linked chat" state instead of guessing.
  useEffect(() => {
    setLinkedConversationId(null);
    setConversationSnippets([]);
    const customerId = selectedOrder?.customerId;
    if (!customerId) return;

    const controller = new AbortController();
    const loadConversationSnippet = async () => {
      try {
        const list = await apiClient.getConversations({ customer_id: customerId, limit: 1 }, controller.signal);
        // Defensive client-side identity check before touching messages.
        const linked = (list.data ?? []).find((c) => String(c.customer_id ?? '') === String(customerId));
        if (!linked) return;
        const messagesResult = await apiClient.getMessages(linked.id, { page: 1, limit: 3, signal: controller.signal });
        if (controller.signal.aborted) return;
        const snippets = (messagesResult.messages || [])
          .slice(-3)
          .map((msg) => msg.content)
          .filter(Boolean);
        setLinkedConversationId(linked.id);
        setConversationSnippets(snippets);
      } catch (err: unknown) {
        if ((err as { code?: string })?.code !== 'ERR_CANCELED') {
          console.error('Failed to load conversation snippet:', err);
        }
      }
    };

    loadConversationSnippet();
    return () => controller.abort();
  }, [selectedOrder?.id, selectedOrder?.customerId]);

  const handleUpdateStatus = async (orderId: string, newStatus: Order['status']) => {
    try {
      let updatedOrder: Order;
      if (newStatus === 'confirmed') {
        updatedOrder = await apiClient.confirmOrder(orderId);
      } else if (newStatus === 'cancelled') {
        // Cancellation has its own endpoint. The generic status PATCH cannot do
        // it: ORDER_STATUS_TRANSITIONS has no path to 'cancelled' from any state,
        // so it always answered 409 and the order stayed active (stock unrestored).
        updatedOrder = await apiClient.cancelOrder(orderId);
      } else {
        updatedOrder = await apiClient.updateOrder(orderId, { status: newStatus });
      }

      setOrders(current => current.map(o =>
        o.id === orderId ? updatedOrder : o
      ));
      if (selectedOrder?.id === orderId) {
        setSelectedOrder(updatedOrder);
      }
      setConfidenceRefresh((count) => count + 1);
      setIsLoading(true);
      setRetryCount((count) => count + 1);
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t('orders.errors.updateStatus')));
    }
  };

  const handleCorrectPaymentMethod = async () => {
    if (!canCorrectPaymentMethod || !selectedOrder || !paymentMethodCorrection) return;
    try {
      setIsUpdatingPaymentMethod(true);
      const updatedOrder = await apiClient.updateOrder(selectedOrder.id, {
        payment_method: paymentMethodCorrection,
      });
      setSelectedOrder(updatedOrder);
      setOrders((current) => current.map((order) => order.id === updatedOrder.id ? updatedOrder : order));
      setConfidenceRefresh((count) => count + 1);
      setIsLoading(true);
      setRetryCount((count) => count + 1);
      toast.success(t('orders.paymentMethodUpdated'));
    } catch (err: unknown) {
      const status = (err as { statusCode?: number; response?: { status?: number } })?.statusCode
        ?? (err as { response?: { status?: number } })?.response?.status;
      if (status === 409) setPaymentMethodCorrectionUnavailable(true);
      toast.error(getErrorMessage(err, t('orders.errors.updateStatus')));
    } finally {
      setIsUpdatingPaymentMethod(false);
    }
  };

  const handleSaveNote = async () => {
    if (!selectedOrder || !detailNote.trim()) return;
    try {
      await apiClient.updateOrder(selectedOrder.id, { note: detailNote });
      setDetailNote('');
      toast.success(t('orders.detailModal.noteSaved'));
    } catch (err: unknown) {
      console.error('Failed to save note:', err);
      toast.error(t('orders.errors.updateStatus'));
    }
  };

  // M08 ORD-17: seed the amendment editor from the current order lines.
  const openAmend = () => {
    if (!selectedOrder) return;
    setAmendDraft({
      items: selectedOrder.items.map((item) => ({
        product_id: item.productId,
        variant_id: item.variantId ?? null,
        name: item.productName + (item.variantName ? ` · ${item.variantName}` : ''),
        quantity: item.quantity,
      })),
      discount: String((selectedOrder as { discount?: number }).discount ?? 0),
      note: selectedOrder.note ?? '',
    });
    setAmendOpen(true);
  };

  const submitAmend = async () => {
    if (!selectedOrder || !amendDraft) return;
    setIsAmending(true);
    try {
      const updated = await apiClient.amendOrder(selectedOrder.id, {
        items: amendDraft.items.map((line) => ({
          product_id: line.product_id,
          ...(line.variant_id ? { variant_id: line.variant_id } : {}),
          quantity: Math.max(1, Number(line.quantity) || 1),
        })),
        discount: Number(amendDraft.discount) || 0,
        note: amendDraft.note,
      });
      setSelectedOrder(updated);
      setAmendOpen(false);
      setAmendDraft(null);
      setActivityRefresh((n) => n + 1);
      setRetryCount((n) => n + 1);
      toast.success(t('orders.amend.saved'));
    } catch (err: unknown) {
      // The server refuses post-dispatch/post-payment amendments (409) and the
      // reconciliation is stock-safe — surface the reason, never a silent fail.
      toast.error(getErrorMessage(err, t('orders.amend.failed')));
    } finally {
      setIsAmending(false);
    }
  };

  // M08 ORD-19: load durable activity history when a detail opens.
  useEffect(() => {
    if (!selectedOrder) { setActivityEvents(null); setActivityFailed(false); setAmendOpen(false); return; }
    let cancelled = false;
    setActivityEvents(null);
    setActivityFailed(false);
    apiClient.getOrderActivity(selectedOrder.id)
      .then((res) => { if (!cancelled) setActivityEvents(res.events); })
      .catch(() => { if (!cancelled) { setActivityEvents(null); setActivityFailed(true); } });
    return () => { cancelled = true; };
  }, [selectedOrder?.id, activityRefresh]);

  // M08 ORD-16 (D13): export is the SERVER authority — the same filters, the
  // full shop scope (≤5000 honest cap, truncation disclosed), formula-escaped.
  // The old client-side export silently produced a CSV of the loaded page and
  // five columns only; that whole path is gone.
  const [isExporting, setIsExporting] = useState(false);
  const handleExport = async () => {
    setIsExporting(true);
    try {
      const dateRange = resolveDateRange(dateFilter);
      const { truncated } = await apiClient.downloadOrdersCsv({
        search: appliedSearchQuery || undefined,
        ...dateRange,
        order_status: orderStatusFilter === 'all' ? undefined : orderStatusFilter,
        payment_status: paymentStatusFilter === 'all' ? undefined : paymentStatusFilter,
        fulfillment_status: fulfillmentStatusFilter === 'all' ? undefined : fulfillmentStatusFilter,
        delivery_bucket: deliveryBucket === 'all' ? undefined : deliveryBucket,
      });
      if (truncated) toast.info(t('orders.exportStatus.truncated'));
      else toast.success(t('orders.exportStatus.done'));
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t('orders.errors.exportFailed')));
    } finally {
      setIsExporting(false);
    }
  };

  // M08 ORD-14: open/refetch the returns workspace and record a lifecycle
  // decision. Approvals never claim restock — only "received" does, and the
  // server refuses non-owner/admin decisions with 403 the UI surfaces honestly.
  const openReturnsPanel = async (page = 1) => {
    setShowReturns(true);
    setReturnsLoadFailed(false);
    setReturnsPage(page);
    try {
      const result = await apiClient.getReturnRequests({ page, limit: 50 });
      setReturnRequests(result.rows);
      setReturnsMeta(result.meta);
    } catch (err: unknown) {
      setReturnRequests(null);
      setReturnsMeta(null);
      setReturnsLoadFailed(true);
      toast.error(getErrorMessage(err, t('orders.returns.unavailable')));
    }
  };

  // M08 ORD-14: record a return request straight from the order detail.
  const recordOrderReturn = async (orderId: string) => {
    try {
      await apiClient.initiateReturn(orderId);
      toast.success(t('orders.returns.recorded'));
      void openReturnsPanel();
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t('orders.returns.recordFailed')));
    }
  };

  const decideReturn = async (
    orderId: string,
    status: 'approved' | 'rejected' | 'received',
  ) => {
    try {
      const result = await apiClient.setReturnStatus(orderId, status);
      setReturnRequests((prev) => (prev || []).map((row) => (
        row.orderId === orderId ? { ...row, returnStatus: result.returnStatus } : row
      )));
      if (status === 'received') setRetryCount((n) => n + 1);
      // M-7: each decision says what it did — approval never implies the
      // goods (or stock) came back; receipt confirms restock.
      toast.success(t(`orders.returns.decided.${status}`));
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t('orders.returns.decideFailed')));
    }
  };

  const addProductToOrder = (product: Product, quantity: number = 1) => {
    const existingItem = manualOrder.items.find(item => item.productId === product.id);
    if (existingItem) {
      setManualOrder({
        ...manualOrder,
        items: manualOrder.items.map(item =>
          item.productId === product.id
            ? { ...item, quantity: item.quantity + quantity }
            : item
        )
      });
    } else {
      setManualOrder({
        ...manualOrder,
        items: [
          ...manualOrder.items,
          {
            productId: product.id,
            productName: product.name,
            quantity,
            price: product.price,
            sku: product.sku ?? undefined,
          }
        ]
      });
    }
  };

  const removeProductFromOrder = (productId: string) => {
    setManualOrder({
      ...manualOrder,
      items: manualOrder.items.filter(item => item.productId !== productId)
    });
  };

  const updateProductQuantity = (productId: string, quantity: number) => {
    if (quantity <= 0) {
      removeProductFromOrder(productId);
      return;
    }
    setManualOrder({
      ...manualOrder,
      items: manualOrder.items.map(item =>
        item.productId === productId ? { ...item, quantity } : item
      )
    });
  };

  const calculateSubtotal = () => {
    return manualOrder.items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  };

  const calculateTotal = () => {
    const subtotal = calculateSubtotal();
    return subtotal - manualOrder.discount + manualOrder.tax + manualOrder.delivery;
  };

  const handleCreateOrder = async () => {
    if (!manualOrder.customerName.trim()) { toast.error(t('orders.errors.nameRequired')); return; }
    if (!manualOrder.customerPhone.trim()) { toast.error(t('orders.errors.phoneRequired')); return; }
    if (!manualOrder.paymentMethod) { toast.error(t('orders.errors.paymentMethodRequired')); return; }
    if (!manualOrder.division || !manualOrder.district || !manualOrder.upazila || !manualOrder.streetAddress.trim()) {
      toast.error(t('orders.errors.addressRequired')); return;
    }
    if (manualOrder.items.length === 0) { toast.error(t('orders.errors.itemRequired')); return; }

    try {
      setIsCreating(true);

      // Transform frontend order data to backend format
      const selectedDivision = bdGeography.divisions.find((d) => d.id === manualOrder.division);
      const selectedDistrict = selectedDivision?.districts.find((d) => d.id === manualOrder.district);
      const structuredAddress: DeliveryAddress = {
        division: selectedDivision?.name || manualOrder.division,
        district: selectedDistrict?.name || manualOrder.district,
        upazila: manualOrder.upazila,
        area: manualOrder.area.trim() || manualOrder.upazila,
        street_address: manualOrder.streetAddress,
        zone: deriveZone(manualOrder.division, manualOrder.district),
      };
      const validCustomerUuid = manualOrder.customerId
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(manualOrder.customerId.trim());
      const orderData = {
        ...(validCustomerUuid ? { customer_id: manualOrder.customerId!.trim() } : {}),
        customer_name: manualOrder.customerName,
        customer_phone: manualOrder.customerPhone,
        delivery_address: structuredAddress,
        delivery_area: structuredAddress.area,
        channel: manualOrder.channel,
        items: manualOrder.items.map(item => ({
          product_id: item.productId,
          quantity: item.quantity,
          price: item.price
        })),
        discount: manualOrder.discount,
        tax: manualOrder.tax,
        delivery_fee: manualOrder.delivery,
        payment_status: manualOrder.payment,
        payment_method: manualOrder.paymentMethod,
        note: manualOrder.notes
      };

      const requestFingerprint = JSON.stringify(orderData);
      let idempotencyKey = createOrderRetryKeysRef.current.get(requestFingerprint);
      if (!idempotencyKey) {
        idempotencyKey = typeof globalThis.crypto?.randomUUID === 'function'
          ? globalThis.crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        createOrderRetryKeysRef.current.set(requestFingerprint, idempotencyKey);
        if (createOrderRetryKeysRef.current.size > 5) {
          const oldest = createOrderRetryKeysRef.current.keys().next().value;
          if (oldest) createOrderRetryKeysRef.current.delete(oldest);
        }
      }

      const newOrder = await apiClient.createOrder(orderData, idempotencyKey);
      createOrderRetryKeysRef.current.delete(requestFingerprint);
      setSelectedOrder(newOrder);
      setIsLoading(true);
      setRetryCount((count) => count + 1);
      setShowCreateOrder(false);
      toast.success(t('orders.createModal.createSuccess', { orderId: newOrder.orderNumber || newOrder.id }));
      setManualOrder({
        customerId: '',
        customerName: '',
        customerPhone: '',
        deliveryAddress: '',
        division: '',
        district: '',
        upazila: '',
        area: '',
        areaTouched: false,
        streetAddress: '',
        channel: 'manual',
        items: [],
        discount: 0,
        tax: 0,
        delivery: 0,
        payment: 'pending',
        paymentMethod: '',
        notes: '',
        source: 'manual',
        createdBy: 'user',
      });
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t('orders.errors.createFailed')));
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <MotionConfig reducedMotion="user">
    <div className={`em-orders min-h-full p-4 md:p-6 ${selectedOrder ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)] lg:items-start lg:gap-4' : ''}`}>
      <div className="min-w-0">
        {/* Header-removal C1: signal band retired. The sticky AppBar already
            shows "Orders", so only the sr-only h1 landmark remains; the work
            list's own toolbar below carries the actions and honest counts. */}
        <PageHeader title={t('orders.title')} titleMode="srOnly" />

        <section aria-label={t('orders.toolbarLabel')} className="mb-4 rounded-xl border border-em-border bg-em-bg-surface p-3">
          {/* C2: the standalone export/create strip was merged into this
              existing toolbar row — Create keeps a toolbar home, no new band. */}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div role="group" aria-label={t('orders.buckets.label')} className="flex flex-wrap gap-2">
            {[{ key: 'all' as const, labelKey: 'orders.buckets.all', count: worklistCounts?.total }, ...WORKLIST_BUCKETS.map((bucket) => ({
              ...bucket,
              count: worklistCounts ? worklistCounts[bucket.key] : undefined,
            }))].map((bucket) => {
              const active = deliveryBucket === bucket.key;
              return (
                <button
                  key={bucket.key}
                  type="button"
                  aria-pressed={active}
                  data-testid={`orders-bucket-${bucket.key}`}
                  onClick={() => { setIsLoading(true); setDeliveryBucket(bucket.key); }}
                  className={`flex min-h-11 items-center gap-2 rounded-full border px-3 text-xs font-semibold transition-colors ${
                    active
                      ? 'border-em-violet-600 bg-em-violet-600 text-white'
                      : 'border-em-border bg-em-bg-surface text-em-text-primary hover:border-em-violet-600'
                  }`}
                >
                  <span>{t(bucket.labelKey)}</span>
                  <span
                    data-testid={`orders-bucket-count-${bucket.key}`}
                    className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                      active ? 'bg-white/20' : 'bg-em-bg-muted text-em-text-secondary'
                    }`}
                  >
                    {/* M08 ORD-18: counts localize to the active script —
                        ৪৭ beside Bangla labels, Latin digits beside English. */}
                    {bucket.count === undefined ? '—' : formatCount(bucket.count)}
                  </span>
                </button>
              );
            })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={isLoading || loadError || isExporting || !canCorrectPaymentMethod}
                  aria-busy={isExporting}
                  title={canCorrectPaymentMethod ? undefined : t('orders.exportStatus.ownerOnly')}
                  className={`flex min-h-11 items-center gap-2 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 text-sm text-em-violet-700 hover:bg-em-bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`}
                  data-testid="orders-export"
                >
                  <Download className="h-4 w-4" />
                  {isExporting ? t('orders.exportStatus.working') : t('orders.export')}
                </button>
              </div>
              <button
                type="button"
                onClick={() => openReturnsPanel()}
                className={`flex min-h-11 items-center gap-2 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 text-sm text-em-violet-700 hover:bg-em-bg-muted ${FOCUS_RING}`}
                data-testid="orders-returns-open"
              >
                <RotateCcw className="h-4 w-4" />
                {t('orders.returns.title')}
              </button>
              <EmButton variant="primary" onClick={() => setShowCreateOrder(true)} className="gap-2">
                <Plus className="h-4 w-4" />
                {t('orders.createOrder')}
              </EmButton>
            </div>
          </div>
          <div className="grid gap-2 md:grid-cols-[minmax(220px,1fr)_repeat(2,minmax(145px,190px))] xl:grid-cols-[minmax(260px,1fr)_repeat(4,minmax(140px,180px))]">
            <label className="relative block min-w-0">
              <span className="sr-only">{t('orders.searchLabel')}</span>
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-em-text-secondary" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('orders.searchPlaceholder')}
                aria-label={t('orders.searchLabel')}
                className="min-h-11 w-full rounded-lg border border-em-border bg-em-bg-surface pl-10 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-em-violet-600"
              />
            </label>
            <label>
              <span className="sr-only">{t('orders.filterDate')}</span>
              <select aria-label={t('orders.filterDate')} value={dateFilter} onChange={(e) => { setIsLoading(true); setDateFilter(e.target.value); }} className="min-h-11 w-full rounded-lg border border-em-border bg-em-bg-surface px-3 text-sm">
                <option value="all">{t('orders.dateAll')}</option>
                <option value="today">{t('orders.dateToday')}</option>
                <option value="last7days">{t('orders.dateLast7')}</option>
                <option value="last30days">{t('orders.dateLast30')}</option>
              </select>
            </label>
            <label>
              <span className="sr-only">{t('orders.filterOrderStatus')}</span>
              <select aria-label={t('orders.filterOrderStatus')} value={orderStatusFilter} onChange={(e) => { setIsLoading(true); setOrderStatusFilter(e.target.value); }} className="min-h-11 w-full rounded-lg border border-em-border bg-em-bg-surface px-3 text-sm">
                <option value="all">{t('orders.orderStatusAll')}</option>
                <option value="draft">{t('orders.statusDraft')}</option>
                <option value="confirmed">{t('orders.statusConfirmed')}</option>
                <option value="processing">{t('orders.statusProcessing')}</option>
                <option value="completed">{t('orders.statusCompleted')}</option>
                <option value="delivered">{t('orders.statusDelivered')}</option>
                <option value="cancelled">{t('orders.statusCancelled')}</option>
              </select>
            </label>
            <label>
              <span className="sr-only">{t('orders.filterFulfillmentStatus')}</span>
              <select aria-label={t('orders.filterFulfillmentStatus')} value={fulfillmentStatusFilter} onChange={(e) => { setIsLoading(true); setFulfillmentStatusFilter(e.target.value); }} className="min-h-11 w-full rounded-lg border border-em-border bg-em-bg-surface px-3 text-sm">
                <option value="all">{t('orders.fulfillmentStatusAll')}</option>
                <option value="unfulfilled">{t('orders.fulfillmentStatus.unfulfilled')}</option>
                <option value="fulfilled">{t('orders.fulfillmentStatus.fulfilled')}</option>
                <option value="partially_fulfilled">{t('orders.fulfillmentStatus.partially_fulfilled')}</option>
                <option value="cancelled">{t('orders.fulfillmentStatus.cancelled')}</option>
              </select>
            </label>
            <label>
              <span className="sr-only">{t('orders.filterPaymentStatus')}</span>
              <select aria-label={t('orders.filterPaymentStatus')} value={paymentStatusFilter} onChange={(e) => { setIsLoading(true); setPaymentStatusFilter(e.target.value); }} className="min-h-11 w-full rounded-lg border border-em-border bg-em-bg-surface px-3 text-sm">
                <option value="all">{t('orders.paymentStatusAll')}</option>
                <option value="pending">{t('orders.paymentStatus.pending')}</option>
                <option value="paid">{t('orders.paymentStatus.paid')}</option>
                <option value="unpaid">{t('orders.paymentStatus.unpaid')}</option>
                <option value="partially_paid">{t('orders.paymentStatus.partially_paid')}</option>
                <option value="refunded">{t('orders.paymentStatus.refunded')}</option>
              </select>
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-em-text-secondary">{t('orders.listScope')}</p>
            <button
              type="button"
              onClick={() => {
                setIsLoading(true);
                setSearchQuery('');
                setOrderStatusFilter('all');
                setFulfillmentStatusFilter('all');
                setPaymentStatusFilter('all');
                setDateFilter('all');
                setDeliveryBucket('all');
              }}
              className="inline-flex min-h-11 items-center text-xs font-semibold text-em-violet-700 hover:underline"
            >
              {t('orders.clearFilters')}
            </button>
          </div>
        </section>

        {deepLinkError && (
          <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-em-danger-700/30 bg-em-danger-100 p-3 text-sm">
            <span>{t('orders.deepLinkFailed')}</span>
            <button type="button" onClick={() => setDeepLinkRetry((retry) => retry + 1)} className="font-semibold text-em-violet-700 hover:underline">
              {t('orders.retry')}
            </button>
          </div>
        )}

        {isLoading || searchQuery !== appliedSearchQuery ? (
          <div role="status" className="rounded-xl border border-em-border bg-em-bg-surface p-8 text-center text-sm text-em-text-secondary">
            <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" />
            {t('orders.loading')}
          </div>
        ) : loadError ? (
          <div role="alert" className="rounded-xl border border-em-danger-700/30 bg-em-bg-surface p-8 text-center">
            <p className="text-sm text-em-text-primary">{t('orders.loadError')}</p>
            <button type="button" onClick={() => setRetryCount((count) => count + 1)} className="mt-3 rounded-lg bg-em-violet-600 px-4 py-2 text-sm font-semibold text-white">
              {t('orders.retry')}
            </button>
          </div>
        ) : orders.length === 0 ? (
          <div className="rounded-xl border border-em-border bg-em-bg-surface p-10 text-center">
            <PackageIcon className="mx-auto mb-3 h-10 w-10 text-em-text-secondary" />
            <p className="text-sm font-medium text-em-text-secondary">
              {appliedSearchQuery || orderStatusFilter !== 'all' || fulfillmentStatusFilter !== 'all' || paymentStatusFilter !== 'all' || dateFilter !== 'all' || deliveryBucket !== 'all'
                ? t('orders.noMatches')
                : t('orders.emptyShop')}
            </p>
          </div>
        ) : (
          <>
            <div className="space-y-3 md:hidden">
              {orders.map((order) => (
                <OrderRow
                  key={order.id}
                  order={order}
                  formatCurrency={formatCurrency}
                  formatDate={formatDate}
                  onViewDetail={setSelectedOrder}
                  onDispatch={(selected) => { setSelectedOrder(selected); setShowCourierModal(true); }}
                />
              ))}
            </div>
            <div className="hidden overflow-hidden rounded-xl border border-em-border bg-em-bg-surface md:block">
              <p className="border-b border-em-border px-3 py-2 text-xs text-em-text-secondary">{t('orders.desktopTableScrollHint')}</p>
              <div className="overflow-x-auto">
                <table className="min-w-[1240px] w-full border-collapse text-left text-sm">
                  <thead className="bg-em-bg-muted/60 text-xs uppercase tracking-wide text-em-text-secondary">
                    <tr>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.orderId')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.customer')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.items')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.channel')}</th>
                      <th className="px-3 py-3 text-right font-semibold">{t('orders.columns.total')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.status')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.payment')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.delivery')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.expectedCollection')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.created')}</th>
                      <th className="px-3 py-3 font-semibold">{t('orders.columns.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-em-border">
                    {orders.map((order) => (
                      <OrderTableRow
                        key={order.id}
                        order={order}
                        selected={selectedOrder?.id === order.id}
                        formatCurrency={formatCurrency}
                        formatDate={formatDate}
                        onViewDetail={setSelectedOrder}
                        onDispatch={(selected) => { setSelectedOrder(selected); setShowCourierModal(true); }}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
              {/* M08 ORD-18: honest server pagination. The count is the total
                  the CURRENT filters match — not the length of this page — and
                  numbers localize to bn-BD digits beside Bangla copy (the
                  Latin-numeral/Bangla-text mix a raw interpolation would
                  produce here reads as machine output to the merchant). */}
              {pageMeta && !loadError && (
                <nav
                  className="flex flex-wrap items-center justify-between gap-3 border-t border-em-border px-4 py-3"
                  aria-label={t('orders.pagination.aria')}
                  data-testid="orders-pagination"
                >
                  <p className="text-xs text-em-text-secondary" data-testid="orders-pagination-summary">
                    {t('orders.pagination.summary', {
                      page: formatCount(pageMeta.page),
                      pages: formatCount(pageMeta.pages),
                      total: formatCount(pageMeta.total),
                    })}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      disabled={isLoading || pageMeta.page <= 1}
                      className={`min-h-11 rounded-lg border border-em-border-strong px-3 text-sm text-em-text-primary hover:bg-em-bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      {t('orders.pagination.prev')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPage((p) => p + 1)}
                      disabled={isLoading || pageMeta.page >= pageMeta.pages}
                      className={`min-h-11 rounded-lg border border-em-border-strong px-3 text-sm text-em-text-primary hover:bg-em-bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      {t('orders.pagination.next')}
                    </button>
                  </div>
                </nav>
              )}
            </div>
          </>
        )}

      {/* Create Order Modal */}
      {showCreateOrder && (
        <div
          className="fixed inset-0 bg-em-midnight-950/60 flex items-center justify-center z-50 p-4"
          onKeyDown={(e) => { if (e.key === 'Escape') setShowCreateOrder(false); }}
          onClick={(e) => { if (e.target === e.currentTarget) setShowCreateOrder(false); }}
        >
          <div ref={createModalRef} data-testid="create-order-modal" role="dialog" aria-modal="true" aria-labelledby="create-order-title" className="bg-em-bg-surface rounded-xl max-w-4xl w-full max-h-[90vh] overflow-y-auto">
            <div className="sticky top-0 bg-em-bg-surface border-b border-em-border px-6 py-4 flex items-center justify-between z-10">
              <h2 id="create-order-title" className="text-2xl font-bold text-em-violet-700">{t('orders.createModal.title')}</h2>
              <button
                onClick={() => setShowCreateOrder(false)}
                aria-label={t('common.close')}
                className={`min-h-11 min-w-11 inline-flex items-center justify-center text-em-text-secondary hover:text-em-violet-700 ${FOCUS_RING}`}
              >
                <XCircle className="w-6 h-6" />
              </button>
            </div>

            <div className="p-6 space-y-6">
              <p role="note" className="rounded-lg border border-em-warning-700/30 bg-em-warning-100 p-3 text-sm text-em-warning-700 font-bn">
                {t('orders.createModal.draftStockDisclosure')}
              </p>
              {/* Customer Info */}
              <div>
                <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.createModal.customerSection')}</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-em-text-primary mb-2">
                      {t('orders.createModal.customerName')} <span className="text-em-danger-700">*</span>
                    </label>
                    <input
                      type="text"
                      value={manualOrder.customerName}
                      onChange={(e) => setManualOrder({ ...manualOrder, customerName: e.target.value })}
                      placeholder={t('orders.createModal.customerNamePlaceholder')}
                      className="w-full px-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600"
                    />
                  </div>
                  <div>
                    <BDPhoneInput
                      label={t('orders.createModal.phone')}
                      value={manualOrder.customerPhone}
                      onChange={(raw) => setManualOrder({ ...manualOrder, customerPhone: raw })}
                      required
                      id="order-customer-phone"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-em-text-primary mb-2">{t('orders.createModal.channel')}</label>
                    <select
                      value={manualOrder.channel}
                      onChange={(e) => setManualOrder({ ...manualOrder, channel: e.target.value })}
                      className="w-full px-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600"
                    >
                      <option value="manual">{t('orders.createModal.channelManual')}</option>
                      <option value="facebook">{t('orders.createModal.channelFacebook')}</option>
                      <option value="messenger">{t('orders.createModal.channelMessenger', 'Messenger')}</option>
                      <option value="webchat">{t('orders.createModal.channelWebChat')}</option>
                      <option value="telegram">{t('orders.createModal.channelTelegram')}</option>
                    </select>
                  </div>
                </div>
                <p className="mt-3 text-xs text-em-text-secondary">{t('orders.createModal.customerHint')}</p>

                {/* Delivery Address — structured BD geography */}
                <div>
                  <label className="block text-sm font-medium text-em-text-primary mb-2">
                    {t('orders.createModal.address')} <span className="text-em-danger-700">*</span>
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-2">
                    <select
                      value={manualOrder.division}
                      onChange={(e) => setManualOrder({ ...manualOrder, division: e.target.value, district: '', upazila: '', area: '', areaTouched: false })}
                      className="w-full px-3 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600 text-sm"
                    >
                      <option value="">{t('orders.form.division')}</option>
                      {bdGeography.divisions.map((div) => (
                        <option key={div.id} value={div.id}>{div.name} / {div.name_bn}</option>
                      ))}
                    </select>
                    <select
                      value={manualOrder.district}
                      onChange={(e) => setManualOrder({ ...manualOrder, district: e.target.value, upazila: '', area: '', areaTouched: false })}
                      disabled={!manualOrder.division}
                      className="w-full px-3 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600 text-sm disabled:bg-em-bg-muted"
                    >
                      <option value="">{t('orders.form.district')}</option>
                      {bdGeography.divisions
                        .find((d) => d.id === manualOrder.division)
                        ?.districts.map((dist) => (
                          <option key={dist.id} value={dist.id}>{dist.name} / {dist.name_bn}</option>
                        ))}
                    </select>
                    <select
                      value={manualOrder.upazila}
                      onChange={(e) => setManualOrder({
                        ...manualOrder,
                        upazila: e.target.value,
                        area: manualOrder.areaTouched ? manualOrder.area : e.target.value,
                      })}
                      disabled={!manualOrder.district}
                      className="w-full px-3 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600 text-sm disabled:bg-em-bg-muted"
                    >
                      <option value="">{t('orders.form.upazila')}</option>
                      {bdGeography.divisions
                        .find((d) => d.id === manualOrder.division)
                        ?.districts.find((d) => d.id === manualOrder.district)
                        ?.upazilas.map((upazila) => (
                          <option key={upazila} value={upazila}>{upazila}</option>
                        ))}
                    </select>
                  </div>
                  <label className="mb-2 block">
                    <span className="mb-1 block text-xs font-medium text-em-text-secondary">{t('orders.form.courierArea')}</span>
                    <input
                      type="text"
                      value={manualOrder.area}
                      onChange={(e) => setManualOrder({ ...manualOrder, area: e.target.value, areaTouched: true })}
                      placeholder={t('orders.form.courierAreaPlaceholder')}
                      aria-label={t('orders.form.courierArea')}
                      className="w-full rounded-lg border border-em-border-strong px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-em-violet-600"
                    />
                    <span className="mt-1 block text-xs text-em-text-secondary">{t('orders.form.courierAreaHint')}</span>
                  </label>
                  <input
                    type="text"
                    value={manualOrder.streetAddress}
                    onChange={(e) => setManualOrder({ ...manualOrder, streetAddress: e.target.value })}
                    placeholder={t('orders.form.streetAddress')}
                    className="w-full px-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600 text-sm"
                  />
                  {manualOrder.division && manualOrder.district && (
                    <p className="text-xs text-em-text-secondary mt-1">
                      {t('orders.createModal.zone')}: <span className="font-medium text-em-violet-700">{deriveZone(manualOrder.division, manualOrder.district)?.replace(/_/g, ' ')}</span>
                    </p>
                  )}
                </div>
              </div>

              {/* Products — Bug #14: inline search, no separate modal */}
              <div>
                <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.createModal.productsSection')}</h3>

                {/* Inline product search */}
                <div className="relative mb-3">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-em-text-secondary" />
                  <input
                    type="text"
                    placeholder={t('orders.createModal.searchProducts')}
                    value={productSearchQuery}
                    onChange={(e) => setProductSearchQuery(e.target.value)}
                    className="w-full pl-9 pr-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600 text-sm"
                  />
                  {/* Dropdown results */}
                  {productSearchQuery.trim().length >= 1 && (
                    <div className="absolute top-full left-0 right-0 bg-em-bg-surface border border-em-border rounded-lg shadow-lg z-10 max-h-48 overflow-y-auto mt-1">
                      {products
                        .filter(p =>
                          p.name.toLowerCase().includes(productSearchQuery.toLowerCase()) ||
                          (p.sku || '').toLowerCase().includes(productSearchQuery.toLowerCase())
                        )
                        .slice(0, 8)
                        .map(product => (
                          <button
                            key={product.id}
                            type="button"
                            onClick={() => {
                              addProductToOrder(product);
                              setProductSearchQuery('');
                            }}
                            className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-em-success-100 text-left text-sm border-b border-em-border last:border-0"
                          >
                            <span className="font-medium text-em-text-primary truncate">{product.name}</span>
                            <span className="ml-2 text-em-violet-700 font-semibold whitespace-nowrap">{formatCurrency(product.price)}</span>
                          </button>
                        ))
                      }
                      {products.filter(p =>
                        p.name.toLowerCase().includes(productSearchQuery.toLowerCase()) ||
                        (p.sku || '').toLowerCase().includes(productSearchQuery.toLowerCase())
                      ).length === 0 && (
                        <p className="px-4 py-3 text-sm text-em-text-secondary">{t('orders.createModal.noProductsFound')}</p>
                      )}
                    </div>
                  )}
                </div>

                {manualOrder.items.length === 0 ? (
                  <div className="border-2 border-dashed border-em-border-strong rounded-lg p-8 text-center">
                    <PackageIcon className="w-12 h-12 text-em-text-secondary mx-auto mb-3" />
                    <p className="text-em-text-secondary">{t('orders.createModal.noProducts')}</p>
                  </div>
                ) : (
                  <div className="border border-em-border rounded-lg divide-y divide-em-border">
                    {manualOrder.items.map((item, index) => (
                      <div key={index} className="p-4 flex items-center gap-4">
                        <div className="flex-1">
                          {item.productId ? (
                            <ContextualEntityLink to={`/products/${encodeURIComponent(item.productId)}`}>
                              {item.productName}
                            </ContextualEntityLink>
                          ) : (
                            <p className="font-medium text-em-text-primary">{item.productName}</p>
                          )}
                          <p className="text-sm text-em-text-secondary">{t('orders.labels.sku')}: {item.sku} • {formatCurrency(item.price)}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => updateProductQuantity(item.productId, item.quantity - 1)}
                            className="w-8 h-8 border border-em-border-strong rounded hover:bg-em-bg-muted"
                          >
                            -
                          </button>
                          <span className="w-12 text-center text-sm font-medium">{item.quantity}</span>
                          <button
                            onClick={() => updateProductQuantity(item.productId, item.quantity + 1)}
                            className="w-8 h-8 border border-em-border-strong rounded hover:bg-em-bg-muted"
                          >
                            +
                          </button>
                        </div>
                        <div className="w-24 text-right font-semibold text-em-text-primary">
                          {formatCurrency(item.price * item.quantity)}
                        </div>
                        <button
                          onClick={() => removeProductFromOrder(item.productId)}
                          className="text-em-danger-700 hover:text-em-danger-700"
                        >
                          <X className="w-5 h-5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Order Summary */}
              <div className="bg-em-bg-muted rounded-lg p-4">
                <h3 className="font-semibold text-em-text-primary mb-4">{t('orders.createModal.orderSummary')}</h3>
                <div className="space-y-3">
                  <div className="flex justify-between text-sm">
                    <span className="text-em-text-secondary">{t('orders.createModal.subtotal')}:</span>
                    <span className="text-em-text-primary">{formatCurrency(calculateSubtotal())}</span>
                  </div>
                  <div className="flex justify-between text-sm items-center">
                    <span className="text-em-text-secondary">{t('orders.createModal.discount')}:</span>
                    <div className="flex items-center gap-2">
                      <span className="text-em-text-secondary">৳</span>
                      <input
                        type="number"
                        value={manualOrder.discount}
                        onChange={(e) => setManualOrder({ ...manualOrder, discount: parseFloat(e.target.value) || 0 })}
                        className="w-24 px-2 py-1 border border-em-border-strong rounded text-right text-sm"
                        step="0.01"
                        min="0"
                      />
                    </div>
                  </div>
                  <div className="flex justify-between text-sm items-center">
                    <span className="text-em-text-secondary">{t('orders.createModal.vat')}:</span>
                    <div className="flex items-center gap-2">
                      <span className="text-em-text-secondary">৳</span>
                      <input
                        type="number"
                        value={manualOrder.tax}
                        onChange={(e) => setManualOrder({ ...manualOrder, tax: parseFloat(e.target.value) || 0 })}
                        className="w-24 px-2 py-1 border border-em-border-strong rounded text-right text-sm"
                        step="0.01"
                        min="0"
                      />
                    </div>
                  </div>
                  <div className="flex justify-between text-sm items-center">
                    <span className="text-em-text-secondary">{t('orders.createModal.delivery')}:</span>
                    <div className="flex items-center gap-2">
                      <span className="text-em-text-secondary">৳</span>
                      <input
                        type="number"
                        value={manualOrder.delivery}
                        onChange={(e) => setManualOrder({ ...manualOrder, delivery: parseFloat(e.target.value) || 0 })}
                        className="w-24 px-2 py-1 border border-em-border-strong rounded text-right text-sm"
                        step="0.01"
                        min="0"
                      />
                    </div>
                  </div>
                  <div className="border-t border-em-border-strong pt-3 flex justify-between font-bold">
                    <span className="text-em-text-primary">{t('orders.createModal.total')}:</span>
                    <span className="text-em-violet-700 text-lg">{formatCurrency(calculateTotal())}</span>
                  </div>
                </div>
              </div>

              {/* Payment & Notes */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-sm font-medium text-em-text-primary mb-2">
                    {t('orders.createModal.paymentMethod')} <span className="text-em-danger-700">*</span>
                  </label>
                  <select
                    aria-label={t('orders.createModal.paymentMethod')}
                    required
                    value={manualOrder.paymentMethod}
                    onChange={(e) => setManualOrder({ ...manualOrder, paymentMethod: e.target.value })}
                    className="w-full px-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600"
                  >
                    <option value="">{t('orders.createModal.selectPaymentMethod')}</option>
                    {paymentMethodChoices.map((gateway) => (
                      <option key={gateway} value={gateway}>{paymentMethodLabel(gateway)}</option>
                    ))}
                  </select>
                  {paymentMethodsLoadFailed && (
                    <p className="mt-1 text-xs text-em-warning-700">
                      {t('orders.paymentConfigUnavailable')} {' '}
                      <button type="button" onClick={() => setPaymentMethodsRetry((retry) => retry + 1)} className="font-semibold underline">
                        {t('orders.retry')}
                      </button>
                    </p>
                  )}
                </div>
                <div>
                  <label className="block text-sm font-medium text-em-text-primary mb-2">{t('orders.createModal.paymentStatus')}</label>
                  <select
                    value={manualOrder.payment}
                    onChange={(e) => setManualOrder({ ...manualOrder, payment: e.target.value })}
                    className="w-full px-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600"
                  >
                    <option value="pending">{t('orders.createModal.payPending')}</option>
                    <option value="paid">{t('orders.createModal.payPaid')}</option>
                    <option value="unpaid">{t('orders.createModal.payUnpaid')}</option>
                    <option value="refunded">{t('orders.createModal.payRefunded')}</option>
                    <option value="partially_paid">{t('orders.createModal.payPartial')}</option>
                  </select>
                  {(manualOrder.payment === 'unpaid' || manualOrder.payment === 'pending') && (
                    <p className="mt-1.5 flex items-center gap-1 text-xs text-em-warning-700">
                      <AlertTriangle className="w-3 h-3 flex-shrink-0" />
                      {t('orders.createModal.rtoWarning')}
                    </p>
                  )}
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-sm font-medium text-em-text-primary mb-2">{t('orders.createModal.notes')}</label>
                  <input
                    type="text"
                    value={manualOrder.notes}
                    onChange={(e) => setManualOrder({ ...manualOrder, notes: e.target.value })}
                    placeholder={t('orders.createModal.notesPlaceholder')}
                    className="w-full px-4 py-2 border border-em-border-strong rounded-lg focus:outline-none focus:ring-2 focus:ring-em-violet-600"
                  />
                </div>
              </div>
            </div>

            <div className="border-t border-em-border px-6 py-4 flex gap-3">
              <button
                onClick={() => setShowCreateOrder(false)}
                className="flex-1 px-6 py-3 border border-em-border-strong text-em-text-primary rounded-lg hover:bg-em-bg-muted"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={handleCreateOrder}
                disabled={
                  isCreating ||
                  !manualOrder.customerName ||
                  !manualOrder.customerPhone ||
                  !manualOrder.paymentMethod ||
                  (!manualOrder.division || !manualOrder.district || !manualOrder.upazila || !manualOrder.streetAddress.trim()) ||
                  manualOrder.items.length === 0
                }
                className="flex-1 flex items-center justify-center gap-2 px-6 py-3 bg-em-violet-600 text-white rounded-lg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isCreating && <Loader2 className="w-4 h-4 animate-spin" />}
                {t('orders.createModal.createButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* M08 ORD-14 (D9): the returns workspace — ONE lifecycle (rows of the
          authoritative order_returns table). Approval never means receipt:
          restock happens on the explicit "received" decision. The dead legacy
          product-selector modal that used to occupy this slot is deleted. */}
      {showReturns && (
        <div
          className="fixed inset-0 bg-em-midnight-950/60 flex items-center justify-center z-[60] p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t('orders.returns.title')}
          data-testid="returns-panel"
          ref={returnsDialogRef}
          onKeyDown={(e) => { if (e.key === 'Escape') setShowReturns(false); }}
          onClick={(e) => { if (e.target === e.currentTarget) setShowReturns(false); }}
        >
          <div className="bg-em-bg-surface rounded-xl max-w-2xl w-full max-h-[80vh] overflow-hidden flex flex-col">
            <div className="px-6 py-4 border-b border-em-border flex items-center justify-between">
              <h3 className="text-lg font-bold text-em-text-primary">{t('orders.returns.title')}</h3>
              <button
                onClick={() => setShowReturns(false)}
                className="text-em-text-secondary hover:text-em-text-primary"
                aria-label={t('common.close')}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {returnsLoadFailed ? (
                <div className="p-4 rounded-lg bg-em-warning-100 text-em-warning-800 text-sm" role="alert" data-testid="returns-unavailable">
                  {t('orders.returns.unavailable')}
                  <button onClick={() => openReturnsPanel()} className="ml-2 underline font-medium">{t('common.retry')}</button>
                </div>
              ) : returnRequests === null ? (
                <p className="text-sm text-em-text-secondary py-6 text-center">{t('common.loading')}</p>
              ) : returnRequests.length === 0 ? (
                <p className="text-sm text-em-text-secondary py-6 text-center" data-testid="returns-empty">{t('orders.returns.empty')}</p>
              ) : (
                <ul className="space-y-3">
                  {returnRequests.map((row) => (
                    <li key={String(row.returnRef ?? row.orderId)} className="border border-em-border rounded-lg p-4" data-testid={`return-row-${row.orderId}`}>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-medium text-em-text-primary">
                            {row.orderNumber} · {row.customerName} <span className="text-em-text-secondary">({row.customerPhone})</span>
                          </p>
                          <p className="text-sm text-em-text-secondary mt-1">{row.returnReason || t('orders.returns.noReason')}</p>
                          <p className="text-xs text-em-text-secondary mt-1">{row.returnRef} · {formatDate(row.returnRequestedAt)}</p>
                        </div>
                        <span className={`shrink-0 text-xs px-2 py-1 rounded-full ${RETURN_STATUS_TONE[row.returnStatus] ?? 'bg-em-bg-muted text-em-text-secondary'}`} data-testid={`return-status-${row.orderId}`}>
                          {t(`orders.returns.status.${row.returnStatus}`, { defaultValue: row.returnStatus })}
                        </span>
                      </div>
                      {/* m-13: decisions are owner/admin (server enforces; the
                          UI does not dangle buttons that can only 403). */}
                      {canCorrectPaymentMethod && (
                        <div className="mt-3 flex items-center gap-2">
                          {row.returnStatus === 'pending_approval' && (
                            <>
                              <button onClick={() => decideReturn(row.orderId, 'approved')} className={`min-h-11 rounded-lg bg-em-success-700 px-4 text-sm text-white hover:bg-em-success-800 ${FOCUS_RING}`} data-testid={`return-approve-${row.orderId}`}>
                                {t('orders.returns.approve')}
                              </button>
                              <button onClick={() => decideReturn(row.orderId, 'rejected')} className={`min-h-11 rounded-lg border border-em-border-strong px-4 text-sm text-em-text-primary hover:bg-em-bg-muted ${FOCUS_RING}`} data-testid={`return-reject-${row.orderId}`}>
                                {t('orders.returns.reject')}
                              </button>
                            </>
                          )}
                          {/* M-6: approved AND legacy refunded can be received. */}
                          {(row.returnStatus === 'approved' || row.returnStatus === 'refunded') && (
                            <button onClick={() => decideReturn(row.orderId, 'received')} className={`min-h-11 rounded-lg bg-em-violet-600 px-4 text-sm text-white hover:bg-em-violet-700 ${FOCUS_RING}`} data-testid={`return-receive-${row.orderId}`}>
                              {t('orders.returns.receive')}
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {/* M08 review M-5: honest returns pagination — never a capped
                  first page presented as the whole set. */}
              {returnsMeta && returnsMeta.pages > 1 && returnRequests && returnRequests.length > 0 && (
                <nav className="mt-4 flex items-center justify-between border-t border-em-border pt-3" aria-label={t('orders.pagination.aria')}>
                  <p className="text-xs text-em-text-secondary">
                    {t('orders.pagination.summary', {
                      page: formatCount(returnsMeta.page),
                      pages: formatCount(returnsMeta.pages),
                      total: formatCount(returnsMeta.total),
                    })}
                  </p>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => openReturnsPanel(returnsPage - 1)} disabled={returnsPage <= 1} className={`min-h-11 rounded-lg border border-em-border-strong px-3 text-sm ${FOCUS_RING} disabled:opacity-50`}>{t('orders.pagination.prev')}</button>
                    <button type="button" onClick={() => openReturnsPanel(returnsPage + 1)} disabled={returnsPage >= (returnsMeta?.pages || 1)} className={`min-h-11 rounded-lg border border-em-border-strong px-3 text-sm ${FOCUS_RING} disabled:opacity-50`}>{t('orders.pagination.next')}</button>
                  </div>
                </nav>
              )}
            </div>
          </div>
        </div>
      )}
      </div>

      {/* Selected order context; full-screen on mobile, docked beside the table on desktop. */}
      {selectedOrder && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-em-midnight-950/60 p-3 lg:static lg:col-start-2 lg:row-start-1 lg:block lg:bg-transparent lg:p-0"
          role="region"
          aria-label={t('orders.detailModal.title')}
          data-testid="order-detail-panel"
          onKeyDown={(e) => { if (e.key === 'Escape') setSelectedOrder(null); }}
          onClick={(e) => { if (e.target === e.currentTarget) setSelectedOrder(null); }}
        >
          <div className="max-h-[96vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-em-bg-surface p-4 md:p-6 lg:max-h-[calc(100vh-4rem)] lg:max-w-none lg:border lg:border-em-border">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-2xl font-bold text-em-text-primary">{t('orders.detailModal.title')}</h2>
                <p className="text-em-text-secondary mt-1">{selectedOrder.orderNumber || selectedOrder.id}</p>
              </div>
              <button
                onClick={() => setSelectedOrder(null)}
                className="text-em-text-secondary hover:text-em-text-primary"
              >
                <XCircle className="w-6 h-6" />
              </button>
            </div>

            {/* Customer Info */}
            <div className="bg-em-bg-muted rounded-lg p-4 mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.customerSection')}</h3>
              <div className="space-y-2">
                <div className="flex justify-between">
                  <span className="text-em-text-secondary">{t('orders.detailModal.name')}:</span>
                  <span className="text-em-text-primary font-medium">{selectedOrder.customerName}</span>
                </div>
                <div className="flex flex-wrap gap-2 pt-2">
                  {selectedOrder.customerPhone ? (
                    <>
                      <a
                        href={`tel:${selectedOrder.customerPhone}`}
                        className="min-h-12 rounded-lg border border-em-border-strong px-3 py-2 text-sm font-semibold text-em-text-primary"
                      >
                        {t('orders.detailModal.call')}
                      </a>
                    </>
                  ) : (
                    <span className="text-xs text-em-text-secondary">{t('orders.detailModal.noPhone')}</span>
                  )}
                </div>
                <div className="flex justify-between">
                  <span className="text-em-text-secondary">{t('orders.detailModal.channel')}:</span>
                  <span className="text-em-text-primary font-medium capitalize">{orderChannelLabel(selectedOrder.channel, t)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-em-text-secondary">{t('orders.detailModal.created')}:</span>
                  <span className="text-em-text-primary font-medium">
                    {formatDate(selectedOrder.createdAt)}
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-em-bg-muted rounded-lg p-4 mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.deliveryAddress')}</h3>
              {selectedOrder.delivery_address ? (
                <div className="space-y-1 text-sm text-em-text-primary mb-3">
                  {selectedOrder.delivery_address.street_address && (
                    <p>{selectedOrder.delivery_address.street_address}</p>
                  )}
                  {(selectedOrder.delivery_address.upazila || selectedOrder.delivery_address.district) && (
                    <p>{[selectedOrder.delivery_address.upazila, selectedOrder.delivery_address.district].filter(Boolean).join(', ')}</p>
                  )}
                  {selectedOrder.delivery_address.division && (
                    <p>{selectedOrder.delivery_address.division}</p>
                  )}
                  {selectedOrder.delivery_address.zone && (
                    <span className="inline-block text-xs bg-em-info-100 text-em-info-700 px-2 py-0.5 rounded-full mt-1">
                      {t('orders.detailModal.zoneLabel')}: {selectedOrder.delivery_address.zone.replace(/_/g, ' ')}
                    </span>
                  )}
                </div>
              ) : (
                <p className="text-sm text-em-text-primary mb-3">{selectedOrder.deliveryAddress || t('orders.detailModal.noAddress')}</p>
              )}
              {selectedOrder.deliveryAddress && (
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(selectedOrder.deliveryAddress)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="block rounded-lg border border-em-border bg-em-bg-surface p-3 text-sm font-semibold text-em-violet-700"
                >
                  {t('orders.detailModal.viewOnMap')}
                </a>
              )}
            </div>

            <div className="bg-em-bg-muted rounded-lg p-4 mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.paymentStatusLabel')}</h3>
              <p className="text-sm font-medium text-em-text-primary">
                {selectedOrder.payment_status
                  ? t(`orders.paymentStatus.${selectedOrder.payment_status.toLowerCase()}`, { defaultValue: selectedOrder.payment_status })
                  : t('orders.paymentStatus.unknown')}
              </p>
              <p className="mt-1 text-xs text-em-text-secondary">
                {selectedOrder.payment_method || t('orders.paymentMethod.unknown')}
              </p>
              {showPaymentReconciliation && (
                <div role="alert" className="mt-3 rounded-lg border border-em-warning-700/30 bg-em-warning-100 p-3 text-sm text-em-warning-700">
                  <p className="font-semibold">{t(`orders.paymentReconciliation.${reconciliationWarningKey}.title`)}</p>
                  <p className="mt-1">{t(`orders.paymentReconciliation.${reconciliationWarningKey}.body`)}</p>
                  <p className="mt-1 text-xs">{t(`orders.paymentReconciliation.${reconciliationWarningKey}.nextStep`)}</p>
                </div>
              )}
              {!selectedOrder.payment_method && selectedOrder.payment_status?.toLowerCase() !== 'paid' && (
                canCorrectPaymentMethod
                  && !paymentMethodCorrectionUnavailable
                  && !selectedOrderHasCourierRecord
                  && ['draft', 'pending', 'confirmed', 'processing'].includes(selectedOrder.status) ? (
                  <div className="mt-3 border-t border-em-border pt-3">
                    <label className="block text-xs font-semibold text-em-text-primary" htmlFor="order-payment-method-correction">
                      {t('orders.detailModal.paymentMethodCorrection')}
                    </label>
                    <p className="mt-1 text-xs text-em-text-secondary">{t('orders.paymentMethodCorrectionOwnerOnly')}</p>
                    <select
                      id="order-payment-method-correction"
                      value={paymentMethodCorrection}
                      onChange={(event) => setPaymentMethodCorrection(event.target.value)}
                      className="mt-2 w-full rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm"
                    >
                      <option value="">{t('orders.createModal.selectPaymentMethod')}</option>
                      {paymentMethodChoices.map((gateway) => (
                        <option key={gateway} value={gateway}>{paymentMethodLabel(gateway)}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => void handleCorrectPaymentMethod()}
                      disabled={!paymentMethodCorrection || isUpdatingPaymentMethod}
                      className="mt-2 min-h-11 rounded-lg bg-em-violet-600 px-3 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isUpdatingPaymentMethod ? t('orders.loading') : t('orders.detailModal.savePaymentMethod')}
                    </button>
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-em-warning-700">
                    {selectedOrderHasCourierRecord || paymentMethodCorrectionUnavailable
                      ? t('orders.paymentMethodCorrectionLockedByCourier')
                      : canCorrectPaymentMethod
                        ? t('orders.bookingMethodCorrectionUnavailable')
                        : t('orders.paymentMethodCorrectionOwnerOnly')}
                  </p>
                )
              )}
            </div>

            <div className="bg-em-bg-muted rounded-lg p-4 mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.deliveryStatusLabel')}</h3>
              <p className="text-sm font-medium text-em-text-primary">
                {selectedOrder.delivery_status
                  ? t(`orders.deliveryStatus.${selectedOrder.delivery_status.toLowerCase()}`, { defaultValue: selectedOrder.delivery_status })
                  : selectedOrder.fulfillment_status
                    ? t(`orders.fulfillmentStatus.${selectedOrder.fulfillment_status.toLowerCase()}`, { defaultValue: selectedOrder.fulfillment_status })
                    : t('orders.deliveryStatus.unknown')}
              </p>
              <p className="mt-1 text-xs text-em-text-secondary">
                {[selectedOrder.delivery_provider, selectedOrder.delivery_tracking_code].filter(Boolean).join(' · ') || t('orders.deliveryStatus.noTracking')}
              </p>
            </div>

            <div className="bg-em-bg-muted rounded-lg p-4 mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.customerChat')}</h3>
              {linkedConversationId ? (
                conversationSnippets.length === 0 ? (
                  <p className="text-sm text-em-text-secondary">{t('orders.detailModal.linkedChatEmpty')}</p>
                ) : (
                  <div className="space-y-2">
                    {conversationSnippets.map((line, idx) => (
                      <p key={`${selectedOrder.id}-msg-${idx}`} className="rounded-lg bg-em-bg-surface p-3 text-sm text-em-text-primary border border-em-border">
                        {line}
                      </p>
                    ))}
                  </div>
                )
              ) : (
                <p className="text-sm text-em-text-secondary">{t('orders.detailModal.noChatSnippet')}</p>
              )}
              {/* FE-08: navigation only ever for the conversation VERIFIED to
                  belong to this order's customer, via the canonical inbox deep link. */}
              {linkedConversationId && (
                <button
                  type="button"
                  onClick={() => navigate(`/inbox?conversation=${encodeURIComponent(linkedConversationId)}`)}
                  className="mt-3 text-sm font-semibold text-em-violet-700 hover:underline font-bn"
                >
                  {t('orders.detailModal.openConversation')}
                </button>
              )}
            </div>

            {/* Order Meta Information */}
            <div className="bg-em-success-100 rounded-lg p-4 mb-6 border border-em-success-700/20">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.metaSection')}</h3>
              <div className="space-y-2">
                <div className="flex justify-between">
                  <span className="text-em-text-secondary">{t('orders.detailModal.orderSource')}:</span>
                  <span className="text-em-text-primary font-medium capitalize">{orderChannelLabel(selectedOrder.channel, t)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-em-text-secondary">{t('orders.detailModal.createdBy')}:</span>
                  <span className="text-em-text-primary font-medium">
                    {selectedOrder.channel === 'storefront'
                      ? t('orders.detailModal.createdByCustomerWeb')
                      : selectedOrder.channel === 'manual'
                        ? t('orders.detailModal.createdByManual')
                        : t('orders.detailModal.createdByAI')}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-em-text-secondary">{t('orders.detailModal.creationMethod')}:</span>
                  <span className="text-em-text-primary font-medium">
                    {selectedOrder.channel === 'storefront'
                      ? t('orders.detailModal.methodCustomerWebCheckout')
                      : selectedOrder.channel === 'manual'
                        ? t('orders.detailModal.methodManual')
                        : t('orders.detailModal.methodAutomated')}
                  </span>
                </div>
              </div>
            </div>

            {/* Order Items */}
            <div className="mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.itemsSection')}</h3>
              <div className="border border-em-border rounded-lg divide-y divide-em-border">
                {selectedOrder.items.map((item, index) => (
                  <div key={`${item.productId}-${item.variantId ?? index}`} className="p-4 flex justify-between items-center" data-testid={`detail-item-${index}`}>
                    <div className="flex-1">
                      <p className="font-medium text-em-text-primary">{item.productName}</p>
                      {/* M08 ORD-18: the variant the customer actually bought —
                          snapshot from purchase time, never a live re-read. */}
                      {(item.variantName || item.optionValue) && (
                        <p className="text-sm text-em-text-secondary" data-testid={`detail-item-variant-${index}`}>
                          {item.variantName || item.optionValue}
                        </p>
                      )}
                      <p className="text-sm text-em-text-secondary">{t('orders.detailModal.quantity')}: {formatCount(item.quantity)}</p>
                    </div>
                    <p className="text-em-text-primary font-semibold">
                      {formatCurrency(item.price * item.quantity)}
                    </p>
                  </div>
                ))}
              </div>
              
              <div className="mt-4 flex justify-between items-center text-lg font-bold">
                <span>{t('orders.detailModal.total')}:</span>
                <span className="text-em-violet-700">{formatCurrency(selectedOrder.total)}</span>
              </div>
            </div>

            {/* M08 ORD-17: controlled amendment. Offered only in states the
                server will actually accept (pre-dispatch, unpaid). The editor
                is quantity-only for existing lines; the server reconciles
                stock through the deduction provenance and refuses after a
                courier claim or payment — surfaced as a 409 toast, never a
                silent no-op. */}
            {['draft', 'pending', 'confirmed', 'processing'].includes(selectedOrder.status)
              && (selectedOrder.payment_status?.toLowerCase() !== 'paid') && !selectedOrder.delivery_tracking_code && (
              <div className="mb-6" data-testid="order-amend-section">
                {!amendOpen ? (
                  <button
                    type="button"
                    onClick={openAmend}
                    className={`min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-4 text-sm text-em-violet-700 hover:bg-em-bg-muted ${FOCUS_RING}`}
                  >
                    {t('orders.amend.edit')}
                  </button>
                ) : amendDraft && (
                  <div className="rounded-lg border border-em-border p-4">
                    <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.amend.title')}</h3>
                    <div className="space-y-2">
                      {amendDraft.items.map((line, idx) => (
                        <div key={`${line.product_id}-${line.variant_id ?? idx}`} className="flex items-center justify-between gap-2">
                          <span className="flex-1 text-sm text-em-text-primary">{line.name}</span>
                          <label className="sr-only" htmlFor={`amend-qty-${idx}`}>{t('orders.detailModal.quantity')}</label>
                          <input
                            id={`amend-qty-${idx}`}
                            type="number"
                            min={1}
                            value={line.quantity}
                            onChange={(e) => setAmendDraft((draft) => draft && ({
                              ...draft,
                              items: draft.items.map((l, i) => (i === idx ? { ...l, quantity: Number(e.target.value) } : l)),
                            }))}
                            className="w-20 rounded-lg border border-em-border-strong bg-em-bg-surface px-2 py-1 text-sm"
                            data-testid={`amend-qty-${idx}`}
                          />
                        </div>
                      ))}
                    </div>
                    <div className="mt-3">
                      <label className="block text-xs font-semibold text-em-text-primary" htmlFor="amend-discount">{t('orders.amend.discount')}</label>
                      <input
                        id="amend-discount"
                        type="number"
                        min={0}
                        value={amendDraft.discount}
                        onChange={(e) => setAmendDraft((draft) => draft && ({ ...draft, discount: e.target.value }))}
                        className="mt-1 w-full rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm"
                        data-testid="amend-discount"
                      />
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={submitAmend}
                        disabled={isAmending}
                        className="min-h-11 flex-1 rounded-lg bg-em-violet-600 px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                        data-testid="amend-save"
                      >
                        {isAmending ? t('orders.loading') : t('orders.amend.save')}
                      </button>
                      <button
                        type="button"
                        onClick={() => { setAmendOpen(false); setAmendDraft(null); }}
                        disabled={isAmending}
                        className="min-h-11 rounded-lg border border-em-border-strong px-4 text-sm text-em-text-primary hover:bg-em-bg-muted disabled:opacity-50"
                      >
                        {t('common.cancel')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* M08 ORD-14: return decision, inline, for delivered orders. */}
            {selectedOrder.status === 'delivered' && (
              <div className="mb-6" data-testid="order-return-section">
                <button
                  type="button"
                  onClick={() => void recordOrderReturn(selectedOrder.id)}
                  className={`min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-4 text-sm text-em-violet-700 hover:bg-em-bg-muted ${FOCUS_RING}`}
                >
                  {t('orders.returns.record')}
                </button>
              </div>
            )}

            {/* M08 ORD-19: durable activity history (creation/update/amend/
                confirm-effect failures). Honest empty state when none. */}
            <div className="mb-6" data-testid="order-activity-section">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.activity.title')}</h3>
              {activityFailed ? (
                <p className="text-sm text-em-warning-700" role="alert" data-testid="order-activity-unavailable">
                  {t('orders.activity.unavailable')}
                </p>
              ) : activityEvents === null ? (
                <p className="text-sm text-em-text-secondary">{t('common.loading')}</p>
              ) : activityEvents.length === 0 ? (
                <p className="text-sm text-em-text-secondary" data-testid="order-activity-empty">{t('orders.activity.empty')}</p>
              ) : (
                <ul className="space-y-2">
                  {activityEvents.map((event, idx) => (
                    <li key={`${event.at ?? 'e'}-${idx}`} className="text-sm text-em-text-primary border border-em-border rounded-lg p-3" data-testid={`activity-event-${idx}`}>
                      <span className="font-medium">{t(`orders.activity.kind.${event.kind}`, { defaultValue: event.kind })}</span>
                      {event.at && <span className="ml-2 text-xs text-em-text-secondary">{formatDate(event.at)}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* RTO Shield v2 — renders nothing unless this shop has the pilot */}
            <OrderConfidencePanel orderId={selectedOrder.id} refreshKey={confidenceRefresh} />

            {/* Order Status */}
            <div className="mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.updateStatus')}</h3>
              <div className="grid grid-cols-2 gap-2">
                {([
                  { value: 'confirmed' as Order['status'], label: t('orders.statusConfirmed') },
                  { value: 'processing' as Order['status'], label: t('orders.statusProcessing') },
                  { value: 'completed' as Order['status'], label: t('orders.statusCompleted') },
                  { value: 'cancelled' as Order['status'], label: t('orders.statusCancelled') },
                ]).map(({ value, label }) => (
                  <button
                    key={value}
                    onClick={() => handleUpdateStatus(selectedOrder.id, value)}
                    disabled={selectedOrder.status === value}
                    className={`px-4 py-2 rounded-lg text-sm transition-colors ${
                      selectedOrder.status === value
                        ? statusColors[value] + ' opacity-50 cursor-not-allowed'
                        : 'bg-em-bg-muted hover:bg-em-bg-muted text-em-text-primary'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mb-6">
              <h3 className="font-semibold text-em-text-primary mb-3">{t('orders.detailModal.note')}</h3>
              <textarea
                value={detailNote}
                onChange={(e) => setDetailNote(e.target.value)}
                rows={3}
                placeholder={t('orders.detailModal.notePlaceholder')}
                className="w-full rounded-lg border border-em-border-strong px-4 py-2 text-sm"
              />
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                onClick={handleSaveNote}
                className="flex-1 min-w-[120px] px-4 py-2.5 bg-em-midnight-900 text-white rounded-lg hover:bg-em-midnight-950 text-sm"
              >
                {t('orders.detailModal.saveNote')}
              </button>
              <button
                onClick={() => setShowCourierModal(true)}
                disabled={!!selectedOrder.delivery_tracking_code}
                className="flex-1 min-w-[120px] px-4 py-2.5 bg-em-violet-600 text-white rounded-lg hover:bg-em-violet-700 disabled:opacity-50 disabled:cursor-not-allowed text-sm"
              >
                {selectedOrder.delivery_tracking_code ? `ID: ${selectedOrder.delivery_tracking_code}` : t('orders.detailModal.bookCourier')}
              </button>
              {selectedOrder.status === 'draft' && (
                <button
                  onClick={() => handleUpdateStatus(selectedOrder.id, 'confirmed')}
                  className="flex-1 min-w-[120px] px-4 py-2.5 bg-em-violet-600 text-white rounded-lg hover:opacity-90 text-sm"
                >
                  {t('orders.detailModal.confirmOrder')}
                </button>
              )}
              {selectedOrder.status !== 'completed' && (
                <button
                  onClick={() => handleUpdateStatus(selectedOrder.id, 'cancelled')}
                  className="flex-1 min-w-[120px] px-4 py-2.5 bg-em-danger-100 text-em-danger-700 rounded-lg hover:bg-em-danger-100 text-sm"
                >
                  {t('orders.detailModal.cancelOrderBtn')}
                </button>
              )}
              <button
                onClick={() => setSelectedOrder(null)}
                className="w-full px-4 py-2.5 border border-em-border-strong text-em-text-primary rounded-lg hover:bg-em-bg-muted text-sm"
              >
                {t('orders.detailModal.close')}
              </button>
            </div>
          </div>
        </div>
      )}
      {showCourierModal && selectedOrder && (
        <CourierBookingModal
          order={selectedOrder}
          paymentMethodCorrectionUnavailable={paymentMethodCorrectionUnavailable}
          onClose={() => setShowCourierModal(false)}
          onHeld={() => setConfidenceRefresh((n) => n + 1)}
          onBooked={(trackingId, provider) => {
            const updated = { ...selectedOrder, delivery_tracking_code: trackingId, delivery_provider: provider };
            setSelectedOrder(updated);
            setOrders(prev => prev.map(o => o.id === selectedOrder.id ? updated : o));
          }}
        />
      )}
    </div>
    </MotionConfig>
  );
}
