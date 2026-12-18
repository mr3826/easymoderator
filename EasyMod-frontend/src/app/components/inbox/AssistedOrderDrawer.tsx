/**
 * AssistedOrderDrawer — M05 INB-12 in-conversation order preparation.
 * Keeps the live chat transcript visible while the merchant prepares and
 * submits an order straight to the authoritative M08 `POST /api/order`
 * contract with variant pricing/stock awareness and Idempotency-Key protection.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Plus, Search, ShoppingBag, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { getProducts, getProductVariants } from "@/api/domains/product";
import { createInboxAssistedOrder } from "@/api/domains/inbox";
import type { Conversation } from "@/api/types/conversation";
import type { Product, ProductVariant } from "@/api/types/product";
import { getErrorMessage } from "@shared/lib/http/errors";
import { EmButton } from "../dashboard/EmButton";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

const BENGALI_DIGITS: Record<string, string> = {
  "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
  "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9",
};

export function normalizeBdDigits(value: string): string {
  return value.replace(/[০-৯]/g, (ch) => BENGALI_DIGITS[ch] ?? ch);
}

interface CartLine {
  key: string;
  productId: string;
  variantId?: string;
  name: string;
  variantLabel?: string;
  unitPrice: number;
  quantity: number;
  maxStock: number | null;
}

interface AssistedOrderDrawerProps {
  conversation: Conversation;
  onClose: () => void;
  onOrderCreated?: (orderId: string, orderNumber?: string) => void;
}

export function AssistedOrderDrawer({
  conversation,
  onClose,
  onOrderCreated,
}: AssistedOrderDrawerProps) {
  const { t } = useTranslation();
  const [customerName, setCustomerName] = useState(
    conversation.customer?.name || conversation.title || "",
  );
  const [customerPhone, setCustomerPhone] = useState(conversation.customer?.phone || "");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [deliveryFee, setDeliveryFee] = useState("60");
  const [paymentMethod, setPaymentMethod] = useState<"COD" | "bkash" | "nagad">("COD");
  const [note, setNote] = useState("");

  const [productSearch, setProductSearch] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [expandedProductId, setExpandedProductId] = useState<string | null>(null);
  const [variantsByProduct, setVariantsByProduct] = useState<Record<string, ProductVariant[]>>({});
  const [loadingVariantsId, setLoadingVariantsId] = useState<string | null>(null);
  const [lines, setLines] = useState<CartLine[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  const searchGenRef = useRef(0);

  const loadCatalog = async (query: string) => {
    const gen = ++searchGenRef.current;
    setLoadingProducts(true);
    try {
      const params: Record<string, unknown> = { is_active: true };
      if (query.trim()) params.search = query.trim();
      const rows = await getProducts(params);
      if (gen !== searchGenRef.current) return;
      setProducts(Array.isArray(rows) ? rows.filter((p) => p.is_active !== false) : []);
    } catch {
      if (gen !== searchGenRef.current) return;
      setProducts([]);
    } finally {
      if (gen === searchGenRef.current) setLoadingProducts(false);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadCatalog(productSearch);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [productSearch]);

  const handleToggleProduct = async (product: Product) => {
    const hasVariants = Array.isArray(product.product_variants) && product.product_variants.length > 0;
    if (!hasVariants) {
      addLine(product, null);
      return;
    }
    if (expandedProductId === product.id) {
      setExpandedProductId(null);
      return;
    }
    setExpandedProductId(product.id);
    if (!variantsByProduct[product.id]) {
      setLoadingVariantsId(product.id);
      try {
        const res = await getProductVariants(product.id);
        setVariantsByProduct((prev) => ({
          ...prev,
          [product.id]: (res.variants || []).filter((v) => v.is_active !== false),
        }));
      } catch {
        setVariantsByProduct((prev) => ({ ...prev, [product.id]: [] }));
      } finally {
        setLoadingVariantsId(null);
      }
    }
  };

  const addLine = (product: Product, variant: ProductVariant | null) => {
    idempotencyKeyRef.current = null;
    const key = variant ? `${product.id}:${variant.id}` : product.id;
    const unitPrice = variant && variant.price !== null && variant.price !== undefined
      ? Number(variant.price)
      : Number(product.price);
    const variantLabel = variant
      ? [variant.option_name, variant.option_value].filter(Boolean).join(": ")
      : undefined;
    const maxStock = product.track_quantity === false
      ? null
      : Number(variant ? variant.quantity : (product.quantity ?? 0));

    setLines((prev) => {
      const existing = prev.find((l) => l.key === key);
      if (existing) {
        return prev.map((l) => (l.key === key ? { ...l, quantity: l.quantity + 1 } : l));
      }
      return [
        ...prev,
        {
          key,
          productId: product.id,
          variantId: variant?.id,
          name: product.name,
          variantLabel,
          unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
          quantity: 1,
          maxStock,
        },
      ];
    });
  };

  const updateQty = (key: string, delta: number) => {
    idempotencyKeyRef.current = null;
    setLines((prev) =>
      prev
        .map((l) => (l.key === key ? { ...l, quantity: Math.max(0, l.quantity + delta) } : l))
        .filter((l) => l.quantity > 0),
    );
  };

  const subtotal = useMemo(
    () => lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0),
    [lines],
  );
  const parsedFee = useMemo(() => {
    const n = Number(normalizeBdDigits(deliveryFee).trim());
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }, [deliveryFee]);
  const grandTotal = subtotal + parsedFee;

  const handleSubmit = async () => {
    const cleanName = customerName.trim();
    const cleanPhone = normalizeBdDigits(customerPhone).replace(/[\s-]/g, "").trim();
    const cleanAddress = deliveryAddress.trim();
    if (!cleanName || !cleanPhone || !cleanAddress || lines.length === 0) {
      setError(t("inbox.assistedOrder.missingFields"));
      return;
    }

    setSubmitting(true);
    setError(null);
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `inbox-order-${conversation.id}-${Date.now()}`;
    }

    try {
      const created = await createInboxAssistedOrder(
        {
          ...(conversation.customer_id ? { customer_id: conversation.customer_id } : {}),
          conversation_id: conversation.id,
          meta_channel_id: conversation.meta_channel_id ?? conversation.metaChannel?.id ?? null,
          channel: conversation.channel || "messenger",
          customer_name: cleanName,
          customer_phone: cleanPhone,
          delivery_address: cleanAddress,
          delivery_fee: parsedFee,
          payment_method: paymentMethod,
          ...(note.trim() ? { note: note.trim() } : {}),
          items: lines.map((l) => ({
            product_id: l.productId,
            ...(l.variantId ? { variant_id: l.variantId } : {}),
            quantity: l.quantity,
            price: l.unitPrice,
          })),
        },
        idempotencyKeyRef.current,
      );
      idempotencyKeyRef.current = null;
      const orderNum = created.order_number || created.orderNumber || "";
      toast.success(t("inbox.assistedOrder.created", { orderNumber: orderNum || created.id }));
      onOrderCreated?.(created.id, orderNum);
      onClose();
    } catch (err) {
      setError(getErrorMessage(err, t("inbox.assistedOrder.failed")));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <aside
      data-testid="inbox-assisted-order-drawer"
      aria-label={t("inbox.assistedOrder.title")}
      className="flex h-full w-full flex-col overflow-y-auto border-l border-em-border bg-em-bg-surface p-4 space-y-4"
    >
      <div className="flex items-center justify-between gap-2 border-b border-em-border pb-3">
        <div className="flex items-center gap-2">
          <ShoppingBag className="h-4 w-4 text-em-violet-700" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-em-text-primary">
            {t("inbox.assistedOrder.title")}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-bg-muted ${FOCUS_RING}`}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {/* Product & Variant Picker */}
      <section className="space-y-2">
        <label className="block text-xs font-semibold uppercase tracking-wide text-em-text-secondary">
          {t("inbox.assistedOrder.productsLabel")}
        </label>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-3.5 h-4 w-4 text-em-text-disabled" aria-hidden="true" />
          <input
            type="text"
            data-testid="assisted-order-product-search"
            value={productSearch}
            onChange={(e) => setProductSearch(e.target.value)}
            placeholder={t("inbox.composer.productCardSearch")}
            className={`w-full min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface pl-8 pr-3 py-2 text-xs text-em-text-primary ${FOCUS_RING}`}
          />
        </div>
        <div className="max-h-40 divide-y divide-em-border overflow-y-auto rounded-lg border border-em-border">
          {loadingProducts && (
            <p className="p-2.5 text-xs text-em-text-secondary">{t("inbox.composer.productCardLoading")}</p>
          )}
          {!loadingProducts && products.length === 0 && (
            <p className="p-2.5 text-xs text-em-text-secondary">{t("inbox.composer.productCardNoResults")}</p>
          )}
          {!loadingProducts && products.map((product) => {
            const hasVariants = Array.isArray(product.product_variants) && product.product_variants.length > 0;
            const expanded = expandedProductId === product.id;
            const variants = variantsByProduct[product.id] ?? [];
            return (
              <div key={product.id} className="p-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-em-text-primary">{product.name}</p>
                    <p className="em-tabular text-em-text-secondary">৳{Number(product.price)}</p>
                  </div>
                  <button
                    type="button"
                    data-testid={`assisted-order-add-${product.id}`}
                    onClick={() => void handleToggleProduct(product)}
                    className={`inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md border border-em-border-strong px-2.5 py-1 text-xs font-medium text-em-text-primary hover:bg-em-bg-muted ${FOCUS_RING}`}
                  >
                    <Plus className="h-3 w-3" aria-hidden="true" />
                    {hasVariants ? t("inbox.composer.selectVariant") : t("inbox.assistedOrder.addItem")}
                  </button>
                </div>
                {expanded && (
                  <div className="mt-2 space-y-1 border-t border-em-border pt-2">
                    {loadingVariantsId === product.id ? (
                      <p className="text-xs text-em-text-secondary">{t("inbox.context.loading")}</p>
                    ) : variants.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => addLine(product, null)}
                        className="text-xs font-medium text-em-violet-700 hover:underline"
                      >
                        {t("inbox.assistedOrder.addBaseProduct")}
                      </button>
                    ) : variants.map((variant) => {
                      const vPrice = variant.price != null ? Number(variant.price) : Number(product.price);
                      const label = [variant.option_name, variant.option_value].filter(Boolean).join(": ");
                      return (
                        <div key={variant.id} className="flex items-center justify-between gap-2 rounded bg-em-bg-muted px-2 py-1">
                          <span className="truncate text-em-text-primary">
                            {label} · <span className="em-tabular">৳{vPrice}</span>
                          </span>
                          <button
                            type="button"
                            data-testid={`assisted-order-variant-${variant.id}`}
                            onClick={() => addLine(product, variant)}
                            className="min-h-8 rounded bg-em-violet-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-em-violet-700"
                          >
                            {t("inbox.assistedOrder.addItem")}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Selected Cart Lines */}
      {lines.length > 0 && (
        <section className="space-y-1.5 rounded-lg border border-em-border bg-em-bg-muted/50 p-2.5">
          {lines.map((line) => (
            <div key={line.key} className="flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-em-text-primary">{line.name}</p>
                {line.variantLabel && (
                  <p className="truncate text-em-text-secondary">{line.variantLabel}</p>
                )}
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={t("inbox.assistedOrder.decreaseQty")}
                  onClick={() => updateQty(line.key, -1)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-em-border-strong bg-em-bg-surface"
                >
                  −
                </button>
                <span className="em-tabular w-6 text-center font-semibold">{line.quantity}</span>
                <button
                  type="button"
                  aria-label={t("inbox.assistedOrder.increaseQty")}
                  onClick={() => updateQty(line.key, 1)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-em-border-strong bg-em-bg-surface"
                >
                  +
                </button>
                <button
                  type="button"
                  aria-label={t("inbox.assistedOrder.removeItem")}
                  onClick={() => updateQty(line.key, -line.quantity)}
                  className="inline-flex h-7 w-7 items-center justify-center text-em-danger-700"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Customer & Delivery Details */}
      <section className="space-y-2.5 text-xs">
        <label className="block">
          <span className="font-medium text-em-text-primary">{t("inbox.assistedOrder.customerName")}</span>
          <input
            type="text"
            data-testid="assisted-order-name"
            value={customerName}
            onChange={(e) => setCustomerName(e.target.value)}
            className={`mt-1 w-full min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary ${FOCUS_RING}`}
          />
        </label>
        <label className="block">
          <span className="font-medium text-em-text-primary">{t("inbox.assistedOrder.customerPhone")}</span>
          <input
            type="tel"
            data-testid="assisted-order-phone"
            value={customerPhone}
            onChange={(e) => setCustomerPhone(e.target.value)}
            placeholder="01XXXXXXXXX"
            className={`mt-1 w-full min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary ${FOCUS_RING}`}
          />
        </label>
        <label className="block">
          <span className="font-medium text-em-text-primary">{t("inbox.assistedOrder.deliveryAddress")}</span>
          <textarea
            data-testid="assisted-order-address"
            rows={2}
            value={deliveryAddress}
            onChange={(e) => setDeliveryAddress(e.target.value)}
            className={`mt-1 w-full rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary ${FOCUS_RING}`}
          />
        </label>
        <div className="grid grid-cols-1 gap-2">
          <label className="block">
            <span className="font-medium text-em-text-primary">{t("inbox.assistedOrder.deliveryFee")}</span>
            <input
              type="text"
              inputMode="numeric"
              data-testid="assisted-order-fee"
              value={deliveryFee}
              onChange={(e) => setDeliveryFee(e.target.value)}
              className={`mt-1 w-full min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary ${FOCUS_RING}`}
            />
          </label>
          <label className="block">
            <span className="font-medium text-em-text-primary">{t("inbox.assistedOrder.paymentMethod")}</span>
            <select
              data-testid="assisted-order-payment"
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value as "COD" | "bkash" | "nagad")}
              className={`mt-1 w-full min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-2.5 py-2 text-sm text-em-text-primary ${FOCUS_RING}`}
            >
              <option value="COD">{t("inbox.assistedOrder.paymentCod")}</option>
              <option value="bkash">bKash</option>
              <option value="nagad">Nagad</option>
            </select>
          </label>
        </div>
        <label className="block">
          <span className="font-medium text-em-text-primary">{t("inbox.assistedOrder.note")}</span>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className={`mt-1 w-full min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary ${FOCUS_RING}`}
          />
        </label>
      </section>

      {/* Totals & Submit */}
      <div className="border-t border-em-border pt-3 space-y-2 text-xs">
        <div className="flex justify-between text-em-text-secondary">
          <span>{t("inbox.assistedOrder.subtotal")}</span>
          <span className="em-tabular">৳{subtotal}</span>
        </div>
        <div className="flex justify-between text-em-text-secondary">
          <span>{t("inbox.assistedOrder.deliveryFee")}</span>
          <span className="em-tabular">৳{parsedFee}</span>
        </div>
        <div className="flex justify-between text-sm font-semibold text-em-text-primary">
          <span>{t("inbox.assistedOrder.grandTotal")}</span>
          <span className="em-tabular" data-testid="assisted-order-total">৳{grandTotal}</span>
        </div>

        {error && (
          <p role="alert" className="rounded-lg border border-em-danger-700/20 bg-em-danger-100 p-2 text-xs text-em-danger-700">
            {error}
          </p>
        )}

        <EmButton
          variant="primary"
          data-testid="assisted-order-submit"
          disabled={submitting || lines.length === 0}
          loading={submitting}
          onClick={() => void handleSubmit()}
          className="w-full justify-center gap-2"
        >
          {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {t("inbox.assistedOrder.confirmOrder")}
        </EmButton>
      </div>
    </aside>
  );
}
