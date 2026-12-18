import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { v4 as uuidv4 } from "uuid";
import {
  createStorefrontCheckout,
  createStorefrontQuote,
  getPublicStorefront,
  getPublicStorefrontProducts,
  getStorefrontCheckoutStatus,
  getStorefrontMessagingHandoff,
  recordStorefrontJourneyEvents,
  resolveStorefrontHandoffContext,
  type StorefrontCheckoutPayload,
  type StorefrontCheckoutResult,
  type StorefrontDetails,
  type StorefrontMessagingHandoff,
  type StorefrontQuote,
} from "@/api/domains/storefront";
import { Card, CardContent, CardHeader } from "@/app/components/ui/card";
import {
  buildHandoffSummary,
  clearPendingCheckout,
  clearStoredCart,
  copyTextToClipboard,
  getOrCreateVisitorId,
  getStorefrontErrorMessage,
  getStorefrontErrorStatus,
  hashCheckoutPayload,
  loadPendingCheckout,
  loadStoredCart,
  localizedProductText,
  normalizeBuyerPhone,
  normalizePublicProductRows,
  productSearchText,
  productHasSoldOutVariants,
  readCampaignRef,
  readHandoffCode,
  readProductDeepLink,
  savePendingCheckout,
  saveStoredCart,
  type PendingCheckoutMarker,
  type DisplayStorefrontProduct,
  type StoredCartItem,
} from "./storefrontUtils";
import { useDialogFocus } from "../inbox/useDialogFocus";

interface CartItem extends StoredCartItem {}

interface BuyerDetails {
  customerName: string;
  customerPhone: string;
  division: string;
  district: string;
  upazila: string;
  streetAddress: string;
  zone: string;
  consent: boolean;
}

const initialBuyer: BuyerDetails = {
  customerName: "",
  customerPhone: "",
  division: "",
  district: "",
  upazila: "",
  streetAddress: "",
  zone: "",
  consent: false,
};

const fieldClassName = "mt-1 min-h-11 w-full rounded-lg border border-em-border-input bg-white px-3 py-2 text-sm text-em-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-em-focus-light";
const QUOTE_TTL_MS = 5 * 60 * 1000;

type BuyerField = keyof BuyerDetails;
type FieldErrors = Partial<Record<BuyerField, string>>;
type CartRowIssue = "missing-product" | "missing-variant" | "sold-out";

interface CartRowView {
  item: CartItem;
  product: DisplayStorefrontProduct | undefined;
  variant: DisplayStorefrontProduct["variants"][number] | undefined;
  issue?: CartRowIssue;
}

function errorForField(field: BuyerField, isBangla: boolean): string {
  const messages: Record<BuyerField, [string, string]> = {
    customerName: ["নাম দিন।", "Enter your name."],
    customerPhone: ["সঠিক বাংলাদেশি মোবাইল নম্বর দিন।", "Enter a valid Bangladesh mobile number."],
    division: ["", ""],
    district: ["জেলা দিন।", "Enter your district."],
    upazila: ["এলাকা / থানা / উপজেলা দিন।", "Enter your delivery area."],
    streetAddress: ["বিস্তারিত ঠিকানা দিন।", "Enter your street address."],
    zone: ["", ""],
    consent: ["অর্ডার পূরণের সম্মতি দিন।", "Give the required order-fulfilment consent."],
  };
  return messages[field][isBangla ? 0 : 1];
}

function productPrice(product: DisplayStorefrontProduct, variantId?: string): number | null {
  const variant = variantId ? product.variants.find((item) => item.id === variantId) : undefined;
  const value = variant?.price ?? product.price;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

function itemKey(item: Pick<CartItem, "productId" | "variantId">): string {
  return `${item.productId}:${item.variantId ?? ""}`;
}

function zoneLabel(zone: string, isBangla: boolean): string {
  if (zone === "inside_dhaka") return isBangla ? "ঢাকার ভেতরে" : "Inside Dhaka";
  if (zone === "sub_dhaka") return isBangla ? "ঢাকার কাছাকাছি" : "Sub-Dhaka";
  return isBangla ? "ঢাকার বাইরে" : "Outside Dhaka";
}

function formatMoney(value: number, language: string): string {
  // M12 pixel review: Intl bn-BD currency style TRAILS U+09F3 (৩,২০০.০০৳),
  // which Hind Siliguri renders like the letter ট — typo-looking and contrary
  // to BD convention. Keep the locale's digits/grouping, prefix ৳ manually.
  const numeric = new Intl.NumberFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
  return `৳${numeric}`;
}

export default function StorefrontBuyer() {
  const { slug } = useParams<{ slug: string }>();
  const [searchParams] = useSearchParams();
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage || i18n.language || "en";
  const isBangla = language.toLowerCase().startsWith("bn");
  const [store, setStore] = useState<StorefrontDetails | null>(null);
  const [products, setProducts] = useState<DisplayStorefrontProduct[]>([]);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string>>({});
  const [cart, setCart] = useState<CartItem[]>(() => (slug ? loadStoredCart(slug) : []));
  const [buyer, setBuyer] = useState<BuyerDetails>(initialBuyer);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [order, setOrder] = useState<StorefrontCheckoutResult | null>(null);
  const [quote, setQuote] = useState<StorefrontQuote | null>(null);
  const [quoteFingerprint, setQuoteFingerprint] = useState<string | null>(null);
  const [quoteFetchedAt, setQuoteFetchedAt] = useState<number | null>(null);
  const [quoteBusy, setQuoteBusy] = useState(false);
  const [quoteAnnouncement, setQuoteAnnouncement] = useState("");
  const [confirmationFingerprint, setConfirmationFingerprint] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [needsReconfirm, setNeedsReconfirm] = useState(false);
  const [handoff, setHandoff] = useState<StorefrontMessagingHandoff | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffCopied, setHandoffCopied] = useState(false);
  const [receiptCopied, setReceiptCopied] = useState(false);
  const [handoffCopyFailed, setHandoffCopyFailed] = useState(false);
  const [contextRestored, setContextRestored] = useState(false);
  const [query, setQuery] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [pendingRecovery, setPendingRecovery] = useState<PendingCheckoutMarker | null>(null);
  const [recoveryRetry, setRecoveryRetry] = useState(0);
  const [checkoutStarted, setCheckoutStartedState] = useState(false);
  const [detailProductId, setDetailProductId] = useState<string | null>(null);
  const [detailImageIndex, setDetailImageIndex] = useState(0);
  const detailDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(detailDialogRef, detailProductId !== null);
  useEffect(() => {
    if (detailProductId === null) return undefined;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setDetailProductId(null);
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [detailProductId]);
  const recoveryGenerationRef = useRef(0);
  const requestIdentity = useRef<{ payloadHash: string; key: string } | null>(null);
  // Review F3: once a NEW order is placed in this session, a late recovery
  // response for an older pending checkout must not overwrite it.
  const placedOrderGenerationRef = useRef<number | null>(null);
  const campaignRef = useMemo(() => readCampaignRef(searchParams.toString()), [searchParams]);
  const ctxCode = useMemo(() => readHandoffCode(searchParams.toString()), [searchParams]);
  // Card-UX §3: Messenger "View details" arrives as /store/<slug>?p=<id>.
  const deepLinkId = useMemo(() => readProductDeepLink(searchParams.toString()), [searchParams]);
  const [highlightedProduct, setHighlightedProduct] = useState<string | null>(null);
  const deepLinkHandled = useRef(false);
  const visitorId = useMemo(() => getOrCreateVisitorId(), []);

  const track = useCallback((name: string, extra: { product_id?: string; variant_id?: string } = {}) => {
    if (!slug) return;
    recordStorefrontJourneyEvents(slug, {
      session_id: visitorId,
      ...(campaignRef ? { campaign_ref: campaignRef } : {}),
      events: [{ name, ...extra }],
    }).catch(() => { /* telemetry never breaks shopping */ });
  }, [slug, visitorId, campaignRef]);

  useEffect(() => {
    let active = true;
    if (!slug) {
      setLoadError(isBangla ? "এই স্টোরফ্রন্টের ঠিকানা পাওয়া যায়নি।" : "This storefront URL is incomplete.");
      setLoading(false);
      return () => { active = false; };
    }

    setLoading(true);
    setLoadError(null);
    Promise.all([getPublicStorefront(slug), getPublicStorefrontProducts(slug)])
      .then(([storeData, productRows]) => {
        if (!active) return;
        setStore(storeData);
        setProducts(normalizePublicProductRows(productRows));
        track("storefront_view");
      })
      .catch((loadFailure) => {
        if (active) setLoadError(getStorefrontErrorMessage(
          loadFailure,
          isBangla ? "স্টোরফ্রন্ট লোড করা যায়নি। পরে আবার চেষ্টা করুন।" : "This storefront could not be loaded. Try again later.",
          language,
        ));
      })
      .finally(() => { if (active) setLoading(false); });

    getStorefrontMessagingHandoff(slug, ctxCode)
      .then((value) => { if (active) setHandoff(value); })
      .catch(() => { if (active) setHandoff({ available: false }); });

    if (ctxCode) {
      resolveStorefrontHandoffContext(slug, ctxCode)
        .then((value) => { if (active && value?.restored) setContextRestored(true); })
        .catch(() => { /* first-time fallback stays silent */ });
    }

    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, isBangla]);

  useEffect(() => {
    if (slug) saveStoredCart(slug, cart);
  }, [slug, cart]);

  // M12 D3c (SF-03 client leg): if a checkout was in flight when the page
  // reloaded/closed, recover the SAME committed order by its idempotency key
  // instead of letting the buyer place a duplicate. The marker holds only the
  // key + slug (no PII); the server resolves the committed order and returns the
  // original receipt. Unknown and transient status failures retain the marker
  // and wait for an explicit retry or start-new action.
  useEffect(() => {
    const generation = ++recoveryGenerationRef.current;
    let active = true;
    setRecovering(false);

    if (!slug) {
      return () => { active = false; };
    }

    const marker = loadPendingCheckout(slug);
    setPendingRecovery(marker);
    setRecoveryError(null);
    if (!marker) {
      return () => { active = false; };
    }

    const recoverySlug = slug;
    const recoveryKey = marker.key;
    const isCurrentRecovery = () => active && generation === recoveryGenerationRef.current;
    const ownsPendingMarker = () => loadPendingCheckout(recoverySlug)?.key === recoveryKey;
    setRecovering(true);
    getStorefrontCheckoutStatus(recoverySlug, recoveryKey)
      .then((result) => {
        if (!isCurrentRecovery() || !ownsPendingMarker()) return;
        // Review F3: a newer order placed in this session wins over a late
        // recovery response for an older pending checkout.
        if (placedOrderGenerationRef.current === generation) return;
        clearPendingCheckout();
        setPendingRecovery(null);
        setRecoveryError(null);
        setOrder(result);
        clearStoredCart(recoverySlug);
        setCart([]);
        track("storefront_order_created", {});
      })
      .catch((error) => {
        if (!isCurrentRecovery()) return;
        if (!ownsPendingMarker()) return;
        const status = getStorefrontErrorStatus(error);
        setPendingRecovery(marker);
        setRecoveryError(status === 404
          ? (isBangla
            ? "আগের অর্ডারটি এখনো পাওয়া যায়নি। মূল অনুরোধটি সম্পন্ন হওয়ার পর আবার যাচাই করুন, অথবা একই কী দিয়ে অর্ডার পুনরায় চেষ্টা করুন।"
            : "The original order is not visible yet. Check again after the first request settles, or retry this order with the same key.")
          : (isBangla
            ? "আগের অর্ডার যাচাই করা যায়নি। আবার যাচাই করুন; নতুন অর্ডার শুরু করলে তবেই নতুন কী তৈরি হবে।"
            : "The previous order could not be checked. Retry the status lookup; a new key is created only when you explicitly start a new order."));
      })
      .finally(() => { if (isCurrentRecovery()) setRecovering(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, recoveryRetry, isBangla]);

  const productsById = useMemo(() => new Map(products.map((product) => [product.id, product])), [products]);

  const visibleProducts = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return products;
    return products.filter((product) => productSearchText(product).includes(needle));
  }, [products, query]);

  const cartRows = useMemo<CartRowView[]>(() => cart.map((item) => {
    const product = productsById.get(item.productId);
    if (!product) return { item, product, variant: undefined, issue: "missing-product" };
    const variant = item.variantId ? product.variants.find((entry) => entry.id === item.variantId) : undefined;
    if (item.variantId && product.variants.length === 0) {
      return { item, product, variant, issue: "missing-variant" };
    }
    if (product.variants.length > 0 && (!item.variantId || !variant)) {
      return { item, product, variant, issue: "missing-variant" };
    }
    if (variant?.available === false || (!variant && product.available === false)) {
      return { item, product, variant, issue: "sold-out" };
    }
    return { item, product, variant };
  }), [cart, productsById]);

  const validCartRows = useMemo(() => cartRows.filter((row) => !row.issue), [cartRows]);
  const validCartItems = useMemo(() => validCartRows.map((row) => row.item), [validCartRows]);
  const cartHasStaleRows = cartRows.some((row) => row.issue === "missing-product" || row.issue === "missing-variant");
  const cartHasSoldOut = cartRows.some((row) => row.issue === "sold-out");
  const cartHasUnknownPrices = validCartRows.some((row) => row.product && productPrice(row.product, row.item.variantId) === null);

  const quoteItems = useMemo(() => validCartItems.map((item) => ({
    product_id: item.productId,
    ...(item.variantId ? { variant_id: item.variantId } : {}),
    quantity: item.quantity,
  })), [validCartItems]);

  const quoteAddress = useMemo(() => ({
    ...(buyer.division.trim() ? { division: buyer.division.trim() } : {}),
    ...(buyer.district.trim() ? { district: buyer.district.trim() } : {}),
    ...(buyer.upazila.trim() ? { upazila: buyer.upazila.trim(), area: buyer.upazila.trim() } : {}),
    ...(buyer.zone.trim() ? { zone: buyer.zone.trim() } : {}),
    ...(buyer.streetAddress.trim() ? { street_address: buyer.streetAddress.trim() } : {}),
  }), [buyer.division, buyer.district, buyer.upazila, buyer.zone, buyer.streetAddress]);

  const detailProduct = useMemo(
    () => (detailProductId ? productsById.get(detailProductId) ?? null : null),
    [detailProductId, productsById],
  );

  // Card-UX §3: land the Messenger "View details" visitor on the EXACT product
  // they tapped. One-shot: only a product already present in this storefront's
  // server-curated rows can match — an unknown/stale id is silently ignored
  // (the shop grid is today's correct fallback), and the highlight is cosmetic
  // emphasis, never an authorization.
  useEffect(() => {
    if (!deepLinkId || deepLinkHandled.current || products.length === 0) return undefined;
    const match = products.find((product) => product.id.toLowerCase() === deepLinkId.toLowerCase());
    deepLinkHandled.current = true;
    if (!match) return undefined;
    setHighlightedProduct(match.id);
    const timer = setTimeout(() => {
       setDetailProductId(match.id);
       document.getElementById(`product-${match.id}`)?.scrollIntoView({
         behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
         block: "center",
       });
      track("storefront_product_view", { product_id: match.id });
    }, 80);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkId, products]);

  useEffect(() => {
    setDetailImageIndex(0);
  }, [detailProductId]);

  const subtotal = useMemo(() => validCartRows.reduce((sum, row) => {
    const price = row.product ? productPrice(row.product, row.item.variantId) : null;
    return sum + (price === null ? 0 : price * row.item.quantity);
  }, 0), [validCartRows]);

  // Authoritative cart pricing (Stage F): every cart or area change re-quotes
  // server-side. Nothing below ever treats a client price as truth.
  useEffect(() => {
    if (!slug || validCartItems.length === 0) {
      setQuote(null);
      setQuoteFingerprint(null);
      setQuoteFetchedAt(null);
      setQuoteBusy(false);
      setConfirmationFingerprint(null);
      return undefined;
    }
    let active = true;
    setQuoteBusy(true);
    setConfirmationFingerprint(null);
    const timer = setTimeout(() => {
      void hashCheckoutPayload({
        slug,
        recipient: {
          name: buyer.customerName.trim(),
          phone: normalizeBuyerPhone(buyer.customerPhone) ?? buyer.customerPhone.trim(),
        },
        items: quoteItems,
        delivery_address: quoteAddress,
      }).then((fingerprint) => createStorefrontQuote(slug, {
        items: quoteItems,
        delivery_address: quoteAddress,
      }).then((value) => {
        if (!active) return;
        setQuote(value);
        setQuoteFingerprint(fingerprint);
        setQuoteFetchedAt(Date.now());
        setQuoteBusy(false);
        setQuoteAnnouncement(isBangla
          ? `মোট ${formatMoney(value.total, language)} — অর্ডার দেওয়ার আগে যাচাই করুন।`
          : `Total updated to ${formatMoney(value.total, language)}. Review it before ordering.`);
      }).catch(() => {
        if (!active) return;
        setQuote(null);
        setQuoteFingerprint(null);
        setQuoteFetchedAt(null);
        setQuoteBusy(false);
      })).catch(() => {
        if (active) setQuoteBusy(false);
      });
    }, 500);
    return () => { active = false; clearTimeout(timer); };
  }, [slug, JSON.stringify(quoteItems), JSON.stringify(quoteAddress), buyer.customerName, buyer.customerPhone, language, isBangla, validCartItems.length]);

  const checkoutStartedRef = useRef(false);
  const setCheckoutStarted = () => {
    if (checkoutStartedRef.current) return;
    checkoutStartedRef.current = true;
    setCheckoutStartedState(true);
    track("storefront_checkout_started");
  };

  const updateBuyer = (key: keyof BuyerDetails, value: string | boolean) => {
    setBuyer((current) => ({ ...current, [key]: value }));
    if (key !== "consent") setCheckoutStarted();
    setOrder(null);
    setCheckoutError(null);
    setConfirmationFingerprint(null);
    setNeedsReconfirm(false);
    setFieldErrors((current) => ({ ...current, [key]: undefined }));
  };

  const addToCart = (product: DisplayStorefrontProduct) => {
    const variantId = product.variants.length > 0 ? selectedVariants[product.id] : undefined;
    if (product.variants.length > 0 && !variantId) return;
    if (product.hasUnsupportedVariants || productPrice(product, variantId) === null) return;
    const chosenVariant = variantId ? product.variants.find((entry) => entry.id === variantId) : undefined;
    if (chosenVariant?.available === false || (!variantId && product.available === false)) return;
    track("storefront_add_to_cart", {
      product_id: product.id,
      ...(variantId ? { variant_id: variantId } : {}),
    });
    setCart((current) => {
      const key = itemKey({ productId: product.id, variantId });
      const existing = current.find((item) => itemKey(item) === key);
      if (!existing) return [...current, { productId: product.id, variantId, quantity: 1 }];
      // M12 D10 (SF-11): the same 99 cap as the + control — addToCart must not
      // bypass it.
      return current.map((item) => itemKey(item) === key ? { ...item, quantity: Math.min(99, item.quantity + 1) } : item);
    });
    setOrder(null);
    setCheckoutError(null);
    setConfirmationFingerprint(null);
    setNeedsReconfirm(false);
  };

  const changeQuantity = (item: CartItem, quantity: number) => {
    if (!Number.isInteger(quantity) || quantity < 1) return;
    setCart((current) => current.map((entry) => itemKey(entry) === itemKey(item) ? { ...entry, quantity } : entry));
    setOrder(null);
    setCheckoutError(null);
    setConfirmationFingerprint(null);
    setNeedsReconfirm(false);
  };

  const removeFromCart = (item: CartItem) => {
    setCart((current) => current.filter((entry) => itemKey(entry) !== itemKey(item)));
    setOrder(null);
    setCheckoutError(null);
    setConfirmationFingerprint(null);
    setNeedsReconfirm(false);
  };

  const handoffLines = useMemo(() => validCartRows.map((row) => {
    const product = row.product;
    if (!product) return null;
    const localized = localizedProductText(product, language);
    const price = productPrice(product, row.item.variantId);
    return {
      productName: localized.name,
      optionLines: row.variant ? [`${row.variant.option_name}: ${row.variant.option_value}`] : [],
      quantity: row.item.quantity,
      priceLine: price === null ? undefined : (isBangla ? `দাম: ${formatMoney(price * row.item.quantity, language)}` : `Price: ${formatMoney(price * row.item.quantity, language)}`),
    };
  }).filter((line): line is NonNullable<typeof line> => line !== null), [validCartRows, language, isBangla]);

  const handoffSummary = useMemo(
    () => (store ? buildHandoffSummary(store.title, handoffLines, isBangla) : ""),
    [store, handoffLines, isBangla],
  );

  const copyHandoffAndOpen = async () => {
    const copied = await copyTextToClipboard(handoffSummary);
    setHandoffCopied(copied);
    setHandoffCopyFailed(!copied);
    // M12 D9 (SF-07): only a REAL copy is counted — a failed clipboard write
    // must never inflate the handoff metric, and the buyer gets an explicit
    // manual-copy fallback instead of a false "copied" claim.
    if (copied) {
      track("storefront_handoff_copied");
      if (handoff?.available && handoff.mme_url) {
        window.open(handoff.mme_url, "_blank", "noopener,noreferrer");
      }
    }
  };

  const submitCheckout = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Review F3: while a pending-checkout recovery read is in flight, block a
    // new submit so the buyer cannot place a second order before recovery settles.
    if (recovering) {
      setCheckoutError(isBangla
        ? "আগের অর্ডারটি যাচাই করা হচ্ছে। একটু অপেক্ষা করুন।"
        : "We are checking your previous order. Please wait a moment.");
      return;
    }
    if (!slug || cart.length === 0) {
      setCheckoutError(isBangla ? "আগে কার্টে একটি পণ্য যোগ করুন।" : "Add an item to your cart first.");
      return;
    }
    if (cartHasStaleRows || cartHasSoldOut || validCartItems.length === 0) {
      setCheckoutError(isBangla
        ? "কার্টের পুরোনো বা স্টক-শেষ পণ্য আগে পর্যালোচনা করে সরান বা নতুন ভ্যারিয়েন্ট বেছে নিন।"
        : "Review the stale or sold-out cart rows first. Remove them or choose a replacement variant.");
      document.getElementById("storefront-cart-heading")?.focus();
      return;
    }

    const nextFieldErrors: FieldErrors = {};
    if (!buyer.customerName.trim()) nextFieldErrors.customerName = errorForField("customerName", isBangla);
    // M12 D5 (SF-10): accept +88/88 and Bangla-digit input, normalize to the
    // canonical 01XXXXXXXXX the server stores. An invalid number keeps its raw
    // form visible with an honest message.
    const normalizedPhone = normalizeBuyerPhone(buyer.customerPhone);
    if (!normalizedPhone) nextFieldErrors.customerPhone = errorForField("customerPhone", isBangla);
    if (!buyer.district.trim()) nextFieldErrors.district = errorForField("district", isBangla);
    if (!buyer.upazila.trim()) nextFieldErrors.upazila = errorForField("upazila", isBangla);
    if (buyer.streetAddress.trim().length < 5) nextFieldErrors.streetAddress = buyer.streetAddress.trim().length === 0
      ? errorForField("streetAddress", isBangla)
      : (isBangla ? "বিস্তারিত ঠিকানায় অন্তত ৫টি অক্ষর লিখুন।" : "Enter at least 5 characters for the street address.");
    if (!buyer.consent) nextFieldErrors.consent = errorForField("consent", isBangla);
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      setCheckoutError(isBangla
        ? "হাইলাইট করা তথ্য ঠিক করে আবার পর্যালোচনা করুন।"
        : "Fix the highlighted details before reviewing your order.");
      const firstInvalid = Object.keys(nextFieldErrors)[0];
      window.requestAnimationFrame(() => document.getElementById(`buyer-${firstInvalid}`)?.focus());
      return;
    }
    if (!normalizedPhone) return;
    setFieldErrors({});
    // Review F4: the fallback quote and the checkout payload must use the SAME
    // address shape (incl. zone/division) so a confirmed total cannot spuriously
    // drift from the server's checkout quote.
    const deliveryAddress = {
      ...(buyer.division.trim() ? { division: buyer.division.trim() } : {}),
      district: buyer.district.trim(),
      upazila: buyer.upazila.trim(),
      area: buyer.upazila.trim(),
      street_address: buyer.streetAddress.trim(),
      ...(buyer.zone.trim() ? { zone: buyer.zone.trim() } : {}),
    };
    const checkoutItems = validCartItems.map((item) => ({
      product_id: item.productId,
      ...(item.variantId ? { variant_id: item.variantId } : {}),
      quantity: item.quantity,
    }));
    const fingerprint = await hashCheckoutPayload({
      slug,
      recipient: { name: buyer.customerName.trim(), phone: normalizedPhone },
      items: checkoutItems,
      delivery_address: deliveryAddress,
    });
    const quoteIsCurrent = Boolean(
      quote
      && quoteFingerprint === fingerprint
      && quoteFetchedAt !== null
      && Date.now() - quoteFetchedAt <= QUOTE_TTL_MS,
    );

    // M12 SF-06: fetching a quote during submit only updates the displayed
    // review. It never establishes confirmation and never commits an order.
    if (!quoteIsCurrent) {
      setQuoteBusy(true);
      try {
        const refreshed = await createStorefrontQuote(slug, { items: checkoutItems, delivery_address: deliveryAddress });
        setQuote(refreshed);
        setQuoteFingerprint(fingerprint);
        setQuoteFetchedAt(Date.now());
        setConfirmationFingerprint(null);
        setNeedsReconfirm(false);
        setQuoteAnnouncement(isBangla
          ? `মোট ${formatMoney(refreshed.total, language)} — অর্ডার দেওয়ার আগে যাচাই করুন।`
          : `Total updated to ${formatMoney(refreshed.total, language)}. Review it before ordering.`);
        setCheckoutError(isBangla
          ? "নতুন মোট দেখুন, তারপর নিশ্চিত করে অর্ডার দিন।"
          : "Review the current total, then confirm to place the order.");
      } catch (quoteFailure) {
        setCheckoutError(getStorefrontErrorMessage(quoteFailure, isBangla
          ? "দাম যাচাই করা যায়নি। আবার চেষ্টা করুন।"
          : "We could not verify the latest prices. Please try again.", language));
      } finally {
        setQuoteBusy(false);
      }
      return;
    }

    if (confirmationFingerprint !== fingerprint) {
      setCheckoutError(isBangla
        ? "দেখানো বর্তমান মোটটি নিশ্চিত করে তারপর অর্ডার দিন।"
        : "Confirm the currently displayed total before placing the order.");
      return;
    }

    if (!quote) return;

    const payload: StorefrontCheckoutPayload = {
      customer_name: buyer.customerName.trim(),
      customer_phone: normalizedPhone,
      delivery_address: deliveryAddress,
      consent: true,
      items: checkoutItems,
      ...(campaignRef ? { campaign_ref: campaignRef } : {}),
      ...(ctxCode ? { ctx: ctxCode } : {}),
      expected_total: quote.total,
    };

    setSubmitting(true);
    setCheckoutError(null);
    try {
      const payloadHash = await hashCheckoutPayload({ slug, payload });
      const existing = requestIdentity.current;
      const pending = loadPendingCheckout(slug);
      const key = pending?.key ?? (existing?.payloadHash === payloadHash ? existing.key : uuidv4());
      requestIdentity.current = { payloadHash, key };
      // M12 D3c (SF-03): persist the key BEFORE the request so a reload/lost
      // response can recover this exact committed order instead of duplicating.
      savePendingCheckout(slug, key);
      const placed = await createStorefrontCheckout(slug, payload, key);
      clearPendingCheckout();
      setPendingRecovery(null);
      setRecoveryError(null);
      placedOrderGenerationRef.current = recoveryGenerationRef.current;
      setOrder(placed);
      setNeedsReconfirm(false);
      if (slug) clearStoredCart(slug);
      setCart([]);
    } catch (checkoutFailure) {
      const code = (checkoutFailure as { code?: string } | undefined)?.code
        ?? ((checkoutFailure as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code);
      if (code === "CHECKOUT_TOTAL_CHANGED") {
        // Honest recovery (COS-06): refetch the server truth and require the
        // buyer to confirm the updated summary — never charge silently.
        setNeedsReconfirm(true);
        setConfirmationFingerprint(null);
        requestIdentity.current = null;
        clearPendingCheckout();
        setPendingRecovery(null);
        setCheckoutError(isBangla
          ? "দাম বা ডেলিভারি চার্জ পরিবর্তন হয়েছে। নতুন মোট টাকার অঙ্ক দেখে আবার নিশ্চিত করুন।"
          : "A price or delivery charge changed. Review the updated total and confirm again.");
        try {
          const refreshed = await createStorefrontQuote(slug, {
            items: payload.items,
            delivery_address: payload.delivery_address,
          });
          setQuote(refreshed);
          setQuoteFingerprint(fingerprint);
          setQuoteFetchedAt(Date.now());
          setQuoteAnnouncement(isBangla
            ? `মোট ${formatMoney(refreshed.total, language)} — আবার নিশ্চিত করুন।`
            : `Total updated to ${formatMoney(refreshed.total, language)}. Confirm again before ordering.`);
        } catch {
          /* the next cart edit retries the quote */
        }
      } else {
        const marker = loadPendingCheckout(slug);
        setPendingRecovery(marker);
        setRecoveryError(isBangla
          ? "অর্ডারটি সম্পন্ন হয়েছে কি না নিশ্চিত নয়। একই অর্ডার কী দিয়ে আবার চেষ্টা করুন, অথবা নতুন অর্ডার শুরু করুন।"
          : "We cannot tell whether the order completed. Retry with the same checkout key, or explicitly start a new order.");
        setCheckoutError(getStorefrontErrorMessage(
          checkoutFailure,
          isBangla ? "অর্ডার পাঠানো যায়নি। একই তথ্য দিয়ে আবার চেষ্টা করুন।" : "Your order could not be submitted. Retry with the same details.",
          language,
        ));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const visibleOrder = order;
  const flatFee = store?.settings?.delivery_fee;
  const feeIsFlat = typeof flatFee === "number" && Number.isFinite(flatFee);
  const deliveryNote = store?.settings?.delivery_note?.trim();
  const quoteTotal = quote ? quote.total : null;
  const displayTotal = quoteTotal ?? (!cartHasUnknownPrices && feeIsFlat ? subtotal + Number(flatFee) : null);
  const quoteIsStale = !quote || !quoteFingerprint || !quoteFetchedAt || Date.now() - quoteFetchedAt > QUOTE_TTL_MS;
  const quoteConfirmed = Boolean(confirmationFingerprint && quoteFingerprint === confirmationFingerprint && !quoteIsStale);

  const retryPendingRecovery = () => {
    setRecoveryError(null);
    setRecoveryRetry((value) => value + 1);
  };

  const confirmDisplayedQuote = (checked: boolean) => {
    if (!checked) {
      setConfirmationFingerprint(null);
      return;
    }
    if (!quote || quoteIsStale || quoteBusy || !quoteFingerprint) {
      setConfirmationFingerprint(null);
      return;
    }
    setConfirmationFingerprint(quoteFingerprint);
    setNeedsReconfirm(false);
    setCheckoutError(null);
  };

  const startNewCheckout = () => {
    clearPendingCheckout();
    requestIdentity.current = null;
    setPendingRecovery(null);
    setRecoveryError(null);
    setConfirmationFingerprint(null);
    setNeedsReconfirm(false);
    setCheckoutError(null);
  };

  const copyReceiptLink = async (path: string) => {
    const ok = await copyTextToClipboard(new URL(path, window.location.origin).href);
    setReceiptCopied(ok);
    if (ok) window.setTimeout(() => setReceiptCopied(false), 4000);
  };

  const detailImages = detailProduct
    ? Array.from(new Set([detailProduct.image_url, ...(detailProduct.images ?? [])].filter((value): value is string => Boolean(value))))
    : [];
  const detailLocalized = detailProduct ? localizedProductText(detailProduct, language) : null;
  const detailVariantId = detailProduct ? selectedVariants[detailProduct.id] : undefined;
  const detailVariant = detailProduct && detailVariantId
    ? detailProduct.variants.find((variant) => variant.id === detailVariantId)
    : undefined;
  const detailNeedsVariant = Boolean(detailProduct && detailProduct.variants.length > 0 && !detailVariantId);
  const detailPrice = detailProduct && !detailNeedsVariant ? productPrice(detailProduct, detailVariantId) : null;
  const detailSoldOut = Boolean(detailVariant?.available === false)
    || Boolean(detailProduct && productHasSoldOutVariants(detailProduct))
    || Boolean(detailProduct && !detailVariant && detailProduct.variants.length === 0 && detailProduct.available === false);
  const detailStockLabel = detailSoldOut
    ? (isBangla ? "স্টক শেষ" : "Sold out")
    : detailNeedsVariant
      ? (isBangla ? "ভ্যারিয়েন্ট বেছে নিলে স্টক দেখা যাবে" : "Choose a variant to see stock")
      : detailVariant?.available === null || (!detailVariant && detailProduct?.available === null)
        ? (isBangla ? "স্টক: দোকানের কাছে নিশ্চিত করুন" : "Stock: confirm with the shop")
        : (isBangla ? "স্টক আছে" : "In stock");

  return (
    <main className="em-storefront mx-auto w-full max-w-5xl space-y-6 p-4 pb-16 md:p-8">
      <p id="storefront-quote-status" role="status" aria-live="polite" className="sr-only" aria-atomic="true">
        {quoteBusy
          ? (isBangla ? "সার্ভারের মোট যাচাই হচ্ছে…" : "Checking the server total…")
          : quoteAnnouncement}
      </p>
      {pendingRecovery && !visibleOrder && (
        <section className="em-storefront__recovery rounded-2xl border p-4" aria-labelledby="storefront-recovery-heading">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-[0.14em]">{isBangla ? "অর্ডার যাচাই" : "Order recovery"}</p>
              <h2 id="storefront-recovery-heading" className="mt-1 text-base font-bold">{isBangla ? "আগের অর্ডারটি নিশ্চিত করুন" : "Confirm your previous order"}</h2>
              <p className="mt-1 text-sm leading-5">{recoveryError ?? (isBangla ? "আগের অনুরোধটি সম্পন্ন হয়েছে কি না যাচাই করা হচ্ছে।" : "We are checking whether the previous request completed.")}</p>
            </div>
            <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
              <button type="button" onClick={retryPendingRecovery} disabled={recovering} className="min-h-11 rounded-lg bg-em-violet-700 px-4 text-sm font-semibold text-white disabled:opacity-60">
                {recovering ? (isBangla ? "যাচাই হচ্ছে…" : "Checking…") : (isBangla ? "আবার যাচাই করুন" : "Retry status check")}
              </button>
              <button type="button" onClick={startNewCheckout} className="min-h-11 rounded-lg border border-em-border-strong bg-white px-4 text-sm font-semibold text-em-text-primary">
                {isBangla ? "নতুন অর্ডার শুরু করুন" : "Start a new order"}
              </button>
            </div>
          </div>
        </section>
      )}
      {loading && !visibleOrder ? (
        <p role="status" aria-live="polite" className="py-16 text-center text-sm text-gray-600">{isBangla ? "স্টোরফ্রন্ট লোড হচ্ছে…" : "Loading storefront…"}</p>
      ) : loadError && !visibleOrder ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-5 text-sm leading-6 text-red-900">{loadError}</div>
      ) : visibleOrder ? (
        /* P2-4: the live region is the status line only — a section-wide
           role=status + aria-atomic re-announced the whole order whenever the
           copy button label toggled below. */
        <section aria-labelledby="storefront-order-heading">
          <Card className="em-storefront__receipt">
            <CardHeader>
              <p className="text-xs font-bold uppercase tracking-[0.14em] text-em-violet-700">{store?.title ?? (isBangla ? "দোকানের রশিদ" : "Store receipt")}</p>
              <h1 id="storefront-order-heading" className="text-lg font-bold text-emerald-950">
                <span role="status" aria-live="polite">
                  {isBangla ? `অর্ডার নিশ্চিত — ${visibleOrder.order_number}` : `Order confirmed — ${visibleOrder.order_number}`}
                </span>
              </h1>
            </CardHeader>
            <CardContent className="space-y-3 pb-6 text-sm text-emerald-950">
              <ul className="divide-y divide-emerald-100">
                {visibleOrder.summary.items.map((line, index) => (
                  <li key={`${line.name}-${index}`} className="flex flex-wrap justify-between gap-2 py-2">
                    <span>
                      {isBangla && line.name_bn ? line.name_bn : line.name}
                      {line.option_name ? ` · ${line.option_name}: ${line.option_value}` : ""}
                      {" × "}{line.quantity}
                    </span>
                    <span className="font-semibold">{formatMoney(line.line_total, language)}</span>
                  </li>
                ))}
              </ul>
              <div className="rounded-lg bg-emerald-50 p-3">
                <p>{isBangla ? "পণ্যের মোট" : "Items total"}: {formatMoney(visibleOrder.summary.subtotal, language)}</p>
                <p>{isBangla ? "ডেলিভারি চার্জ" : "Delivery charge"}: {formatMoney(visibleOrder.summary.delivery_fee, language)}</p>
                <p className="font-bold">{isBangla ? "সার্ভার-নিশ্চিত সর্বমোট" : "Server-confirmed total"}: {formatMoney(visibleOrder.total, language)} ({isBangla ? "ক্যাশ অন ডেলিভারি" : "COD"})</p>
              </div>
              {visibleOrder.receipt_path && (
                <div className="flex flex-col gap-2 rounded-lg border border-emerald-200 bg-white p-3 sm:flex-row sm:flex-wrap sm:items-center">
                  <span className="min-w-0 flex-1 font-medium">{isBangla ? "আপনার রশিদ" : "Your receipt"}</span>
                  <button type="button" onClick={() => void copyReceiptLink(visibleOrder.receipt_path!)} className="min-h-10 rounded-lg border border-emerald-700 px-3 text-sm font-semibold text-emerald-800">
                    {receiptCopied ? (isBangla ? "কপি হয়েছে" : "Copied") : (isBangla ? "লিংক কপি" : "Copy link")}
                  </button>
                  {/* P1-2: a raw <a download> here fetched the SPA shell (HTML) under the
                      token's filename. Saving happens on the receipt page itself, which
                      owns the print stylesheet + window.print() button. */}
                  <a className="inline-flex min-h-10 items-center justify-center rounded-lg bg-emerald-700 px-3 text-sm font-semibold text-white" href={visibleOrder.receipt_path}>
                    {isBangla ? "রশিদ খুলুন" : "Open receipt"}
                  </a>
                </div>
              )}
              <p className="text-xs leading-5 text-emerald-900">{isBangla
                ? "এখনো কোনো পেমেন্ট নেওয়া হয়নি এবং কোনো কুরিয়ার বুকিং স্বয়ংক্রিয় নয়। দোকান দরকার হলে আপনাকে কল করবে।"
                : "No payment has been taken and courier booking is not automatic. The shop will call you if needed."}</p>
            </CardContent>
          </Card>
        </section>
      ) : store ? (
        <>
          <header className="em-storefront__identity overflow-hidden rounded-2xl border">
            <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center md:p-8">
              {store.logo_url && <img src={store.logo_url} alt={`${store.title} logo`} className="h-20 w-20 rounded-xl object-cover" />}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-bold uppercase tracking-[0.14em] text-em-violet-700">{isBangla ? "ক্যাশ অন ডেলিভারি" : "Cash on delivery"}</p>
                  {campaignRef && <span className="rounded-full bg-em-sunlight-100 px-2.5 py-1 text-xs font-bold text-em-sunlight-700">{isBangla ? "লাইভ সেল" : "Live sale"} · {campaignRef}</span>}
                </div>
                <h1 className="mt-2 text-2xl font-bold text-em-text-primary md:text-3xl">{store.title}</h1>
                {store.description && <p className="mt-2 max-w-3xl whitespace-pre-line text-sm leading-6 text-em-text-secondary">{store.description}</p>}
              </div>
            </div>
            {campaignRef && (
              <div className="em-storefront__campaign-context px-5 py-3 text-sm md:px-8" aria-label={isBangla ? "ক্যাম্পেইন প্রসঙ্গ" : "Campaign context"}>
                <strong>{isBangla ? "লাইভ সেলের পণ্য" : "Live-sale selection"}</strong>
                <span aria-hidden="true">·</span>
                <span>{isBangla ? `ক্যাম্পেইন: ${campaignRef}` : `Campaign: ${campaignRef}`}</span>
                <span className="text-xs font-medium">{isBangla ? "আপনার অর্ডারে এই রেফারেন্স যুক্ত হবে" : "This reference will stay attached to your order"}</span>
              </div>
            )}
            <div className="border-t border-gray-100 bg-gray-50 px-5 py-3 text-sm text-gray-700 md:px-8">
              <p>{isBangla ? "ডেলিভারি চার্জ" : "Delivery charge"}: {feeIsFlat
                ? formatMoney(Number(flatFee), language)
                : (isBangla ? "আপনার এলাকা অনুযায়ী (মার্জানের সেট করা রেট)" : "By your area (shop's configured rates)")}</p>
              {deliveryNote && <p className="mt-1">{deliveryNote}</p>}
              <p className="mt-1 font-medium">{isBangla ? "অনলাইন পেমেন্ট নেই। কুরিয়ার বুকিং স্বয়ংক্রিয় নয়।" : "No online payment. Courier booking is not automated."}</p>
            </div>
          </header>

          {contextRestored && (
            <p className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
              {isBangla ? "আপনি এই দোকানের চ্যাট থেকে ফিরে এসেছেন — অর্ডার করলে দোকান আপনার চ্যাটের সাথে যুক্ত দেখতে পাবে।" : "You are returning from this shop's chat — the shop will see the link when you order."}
            </p>
          )}

          <section aria-labelledby="storefront-catalog-heading">
            <div className="em-storefront__catalog-toolbar mb-3 flex flex-wrap items-end justify-between gap-3 pb-3">
              <h2 id="storefront-catalog-heading" className="text-xl font-bold text-em-text-primary">{isBangla ? "পণ্য বেছে নিন" : "Choose products"}</h2>
              <label className="text-sm text-gray-700">
                <span className="sr-only">{isBangla ? "পণ্য খুঁজুন" : "Search products"}</span>
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={isBangla ? "নাম বা বর্ণনা খুঁজুন…" : "Search name or description…"}
                  className="min-h-11 w-full rounded-lg border border-em-border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-em-focus-light sm:w-64"
                />
              </label>
            </div>
            {query.trim() && <p role="status" aria-live="polite" className="mb-3 text-xs font-medium text-em-text-secondary">
              {isBangla ? `${visibleProducts.length}টি ফলাফল` : `${visibleProducts.length} result${visibleProducts.length === 1 ? "" : "s"}`}
            </p>}
            {visibleProducts.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gray-300 bg-white p-6 text-sm text-gray-600">{isBangla ? "এই স্টোরে এখন কোনো পণ্য নেই।" : "There are no products in this storefront right now."}</p>
            ) : (
              <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {visibleProducts.map((product) => {
                  const localized = localizedProductText(product, language);
                  const variantId = selectedVariants[product.id];
                  const needsVariant = product.variants.length > 0 && !variantId;
                  const currentPrice = needsVariant ? null : productPrice(product, variantId);
                  const chosenVariant = variantId ? product.variants.find((entry) => entry.id === variantId) : undefined;
                  const allSoldOut = productHasSoldOutVariants(product);
                  const soldOut = Boolean(chosenVariant?.available === false)
                    || allSoldOut
                    || (product.variants.length === 0 && product.available === false);
                  const canAdd = !product.hasUnsupportedVariants
                    && (product.variants.length === 0 || Boolean(variantId))
                    && currentPrice !== null
                    && !soldOut;
                  const image = product.image_url || product.images?.[0];
                  const gallery = product.images ?? [];
                  const stockLabel = soldOut
                    ? (isBangla ? "স্টক শেষ" : "Sold out")
                    : needsVariant
                      ? (isBangla ? "ভ্যারিয়েন্ট বেছে নিন" : "Choose a variant")
                      : chosenVariant?.available === null || (!chosenVariant && product.available === null)
                        ? (isBangla ? "স্টক নিশ্চিত করুন" : "Confirm stock")
                        : (isBangla ? "স্টকে আছে" : "In stock");
                  return (
                    <li key={product.id} id={`product-${product.id}`}
                      className={`scroll-mt-4 rounded-2xl transition-shadow duration-300 ${highlightedProduct === product.id ? "ring-2 ring-em-violet-600 ring-offset-2" : ""}`}>
                      <Card className="em-storefront__product-card h-full overflow-hidden">
                        {image && (
                          <div className={`em-storefront__product-card-media ${gallery.length > 1 ? "flex snap-x snap-mandatory overflow-x-auto" : ""}`} aria-label={`${localized.name} ${isBangla ? "ছবির গ্যালারি" : "image gallery"}`}>
                            {(gallery.length > 1 ? gallery.slice(0, 3) : [image]).map((src, i) => (
                              <img key={`${src}-${i}`} src={src} alt={`${localized.name} ${isBangla ? "ছবি" : "image"} ${i + 1}`} className={`aspect-[4/3] object-cover ${gallery.length > 1 ? "w-full shrink-0 snap-center" : "w-full"}`} loading="lazy" />
                              ))}
                          </div>
                        )}
                        <CardHeader className="em-storefront__product-card-content gap-2">
                          <div className="flex min-w-0 items-start justify-between gap-3">
                            <h3 className="min-w-0 text-base font-semibold text-gray-900">{localized.name}</h3>
                            <span className={`em-storefront__stock-badge shrink-0 ${soldOut ? "em-storefront__stock-badge--sold-out" : needsVariant || chosenVariant?.available === null || (!chosenVariant && product.available === null) ? "em-storefront__stock-badge--unknown" : "em-storefront__stock-badge--available"}`}>{stockLabel}</span>
                          </div>
                          {localized.description && <p className="text-sm leading-5 text-gray-600">{localized.description}</p>}
                          <p className="em-storefront__product-card-price">
                            {currentPrice === null
                              ? (needsVariant ? (isBangla ? "দাম দেখতে ভ্যারিয়েন্ট বাছুন" : "Choose a variant to see price") : (isBangla ? "দাম পাওয়া যায়নি" : "Price unavailable"))
                              : formatMoney(currentPrice, language)}
                          </p>
                        </CardHeader>
                        <CardContent className="em-storefront__product-card-content space-y-3 pb-6">
                          {product.variants.length > 0 && (
                            <div role="radiogroup" aria-label={`${isBangla ? "ভ্যারিয়েন্ট" : "Variant"}: ${localized.name}`}>
                              <p className="text-sm font-medium text-gray-800">{isBangla ? "ভ্যারিয়েন্ট" : "Variant"}</p>
                              <div className="mt-2 flex flex-wrap gap-2">
                                {product.variants.map((variant) => {
                                  const selected = variantId === variant.id;
                                  const unavailable = variant.available === false;
                                  return (
                                    <button
                                      key={variant.id}
                                      type="button"
                                      role="radio"
                                      aria-checked={selected}
                                      disabled={unavailable}
                                      onClick={() => {
                                         setSelectedVariants((current) => ({ ...current, [product.id]: variant.id }));
                                         setOrder(null);
                                         setCheckoutError(null);
                                         setConfirmationFingerprint(null);
                                        if (variantId !== variant.id) track("storefront_product_view", { product_id: product.id, variant_id: variant.id });
                                      }}
                                       className={`inline-flex min-h-11 w-auto max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border px-3 py-2 text-left text-sm font-medium ${selected ? "border-em-violet-700 bg-em-violet-50 text-em-violet-900" : "border-em-border bg-white text-em-text-primary"} ${unavailable ? "cursor-not-allowed border-em-border bg-em-bg-muted text-em-text-disabled" : "hover:border-em-violet-500"}`}
                                    >
                                      <span>{variant.option_name}: {variant.option_value}</span>
                                      <span className="text-xs opacity-75">
                                        {Number.isFinite(Number(variant.price)) ? `· ${formatMoney(Number(variant.price), language)}` : `· ${isBangla ? "দাম নেই" : "no price"}`}
                                      </span>
                                      {unavailable && <span className="text-xs font-semibold">{isBangla ? "শেষ" : "sold out"}</span>}
                                    </button>
                                  );
                                })}
                              </div>
                               {product.available === null && (
                                 <p className="mt-1 text-xs text-gray-500">{isBangla ? "স্টক: দোকানের কাছে নিশ্চিত করুন" : "Stock: confirm with the shop"}</p>
                               )}
                             </div>
                           )}
                           {product.hasUnsupportedVariants && <p className="text-xs text-amber-800">{isBangla ? "এই পণ্যের ভ্যারিয়েন্ট বেছে নেওয়া যাচ্ছে না।" : "This product has variants that are not available for selection."}</p>}
                           <button type="button" onClick={() => { setDetailProductId(product.id); setDetailImageIndex(0); track("storefront_product_view", { product_id: product.id }); }} className="min-h-10 w-full rounded-lg border border-em-violet-700 bg-white px-4 py-2 text-sm font-semibold text-em-violet-800 hover:bg-em-violet-50">
                             {isBangla ? "বিস্তারিত দেখুন" : "View details"}
                           </button>
                            <button type="button" onClick={() => addToCart(product)} disabled={!canAdd} className="min-h-11 w-full rounded-lg bg-em-violet-700 px-4 py-2 text-sm font-semibold text-white hover:bg-em-violet-900 disabled:cursor-not-allowed disabled:opacity-50">
                            {soldOut && isBangla ? "স্টক শেষ" : soldOut ? "Sold out" : (isBangla ? "কার্টে যোগ করুন" : "Add to cart")}
                          </button>
                          {(allSoldOut || !canAdd) && (handoff?.available ?? false) && (
                             <button type="button" onClick={() => { setHandoffOpen(true); }} className="min-h-11 w-full rounded-lg border border-em-violet-700 bg-white px-4 py-2 text-sm font-semibold text-em-violet-800 hover:bg-em-violet-50">
                              {isBangla ? "বিক্রেতাকে মেসেজ করুন" : "Message seller"}
                            </button>
                          )}
                        </CardContent>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {cart.length > 0 && !visibleOrder && (
            <section id="storefront-cart" aria-labelledby="storefront-cart-heading" className="grid scroll-mt-6 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
              <Card className="em-storefront__cart-summary">
                <CardHeader><h2 id="storefront-cart-heading" tabIndex={-1} className="text-lg font-bold">{isBangla ? "আপনার কার্ট" : "Your cart"}</h2></CardHeader>
                <CardContent className="space-y-4 pb-6">
                  <ul className="divide-y divide-gray-200">
                    {cartRows.map(({ item, product, variant, issue }) => {
                      // M12 D10 (SF-11): a saved cart row whose product left the
                      // storefront is shown honestly (not silently dropped) so the
                      // buyer can remove it; it is excluded from the checkout payload.
                      if (!product || issue === "missing-product") {
                        return (
                          <li key={itemKey(item)} className="flex flex-wrap items-center gap-3 py-4 first:pt-0">
                            <div className="min-w-0 flex-1">
                              <p className="font-medium text-gray-500 line-through">{isBangla ? "আর পাওয়া যাচ্ছে না" : "No longer available"}</p>
                              <p className="text-xs text-amber-800">{isBangla ? "এই পণ্যটি এখন এই দোকানে নেই — সরিয়ে দিন।" : "This item is no longer in this store — remove it."}</p>
                            </div>
                            <button type="button" onClick={() => removeFromCart(item)} className="min-h-10 rounded-lg px-2 text-sm font-semibold text-red-700 underline underline-offset-4">
                              {isBangla ? "সরান" : "Remove"}
                            </button>
                          </li>
                        );
                      }
                      const localized = localizedProductText(product, language);
                      const staleVariant = issue === "missing-variant";
                      const soldOut = issue === "sold-out";
                      return (
                        <li key={itemKey(item)} className="flex flex-wrap items-center gap-3 py-4 first:pt-0">
                          <div className="min-w-0 flex-1">
                            <p className="font-medium text-gray-900">{localized.name}</p>
                            {variant && <p className="text-xs text-gray-600">{variant.option_name}: {variant.option_value}</p>}
                            {staleVariant && <p className="mt-1 text-xs font-semibold text-amber-800">{isBangla ? "আপনার বেছে নেওয়া ভ্যারিয়েন্টটি আর নেই — পণ্যটি না বদলে অন্য ভ্যারিয়েন্ট পর্যালোচনা করুন।" : "Your selected variant is no longer available. Review another variant without changing this selection."}</p>}
                            {soldOut && <p className="mt-1 text-xs font-semibold text-red-800">{isBangla ? "এই নির্বাচিত পণ্যের স্টক শেষ।" : "This selected item is sold out."}</p>}
                             {!staleVariant && <p className="mt-1 text-sm text-gray-700">{productPrice(product, item.variantId) === null ? (isBangla ? "দাম দোকানের সার্ভার থেকে নিশ্চিত হবে" : "Price will be confirmed by the shop") : `${formatMoney(productPrice(product, item.variantId)!, language)} ${isBangla ? "প্রতিটি" : "each"}`}</p>}
                          </div>
                          {!staleVariant && !soldOut && (
                            <div className="flex items-center gap-1" role="group" aria-label={`${isBangla ? "পরিমাণ" : "Quantity"}: ${localized.name}`}>
                              <button type="button" onClick={() => item.quantity > 1 ? changeQuantity(item, item.quantity - 1) : removeFromCart(item)} className="min-h-11 min-w-11 rounded-lg border border-gray-300 text-lg font-bold text-gray-700" aria-label={isBangla ? `কমান ${localized.name}` : `Decrease ${localized.name}`}>−</button>
                              <span className="min-w-8 text-center text-sm font-semibold text-gray-900">{item.quantity}</span>
                              <button type="button" onClick={() => changeQuantity(item, Math.min(99, item.quantity + 1))} className="min-h-11 min-w-11 rounded-lg border border-gray-300 text-lg font-bold text-gray-700" aria-label={isBangla ? `বাড়ান ${localized.name}` : `Increase ${localized.name}`}>+</button>
                            </div>
                          )}
                          {staleVariant && (
                            <button type="button" onClick={() => document.getElementById(`product-${product.id}`)?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" })} className="min-h-10 rounded-lg border border-em-violet-700 px-3 text-sm font-semibold text-em-violet-800">
                              {isBangla ? "ভ্যারিয়েন্ট পর্যালোচনা" : "Review variants"}
                            </button>
                          )}
                          <button type="button" onClick={() => removeFromCart(item)} className="min-h-10 rounded-lg px-2 text-sm font-semibold text-red-700 underline underline-offset-4">
                            {isBangla ? "সরান" : "Remove"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {(cartHasSoldOut || cartHasStaleRows) && (
                    <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
                      {isBangla ? "কার্টে কিছু নির্বাচিত পণ্য আর অর্ডার করা যাবে না — সেগুলো সরিয়ে দিন অথবা একই পণ্যের নতুন ভ্যারিয়েন্ট পর্যালোচনা করুন।" : "Some selected cart rows are no longer orderable. Remove them or review a replacement variant."}
                    </p>
                  )}
                  <div className="em-storefront__cart-summary rounded-lg p-3 text-sm leading-5">
                     <p>{isBangla ? "পণ্যের মোট" : "Items total"}: {quote ? formatMoney(quote.subtotal, language) : cartHasUnknownPrices ? (isBangla ? "দোকানের সার্ভারে নিশ্চিত হবে" : "confirmed by the shop") : formatMoney(subtotal, language)}</p>
                    <p>{isBangla ? "ডেলিভারি চার্জ" : "Delivery charge"}: {quote
                      ? `${formatMoney(quote.delivery_fee, language)}${quote.delivery_zone ? ` (${isBangla ? "এলাকা" : "zone"}: ${zoneLabel(quote.delivery_zone, isBangla)})` : ""}`
                      : (isBangla ? "ঠিকানা লিখলে নিশ্চিত হবে" : "confirmed when you enter your area")}</p>
                    <p className="mt-1 font-semibold">{isBangla ? "সর্বমোট" : "Total"}: {displayTotal === null ? (isBangla ? "নিশ্চিত হচ্ছে…" : "calculating…") : formatMoney(displayTotal, language)}</p>
                  </div>
                </CardContent>
              </Card>

              <Card className="em-storefront__checkout-card">
                <CardHeader><h2 id="storefront-checkout-heading" className="text-lg font-bold">{isBangla ? "ডেলিভারির তথ্য" : "Delivery details"}</h2></CardHeader>
                <CardContent className="pb-6">
                  <form noValidate aria-labelledby="storefront-checkout-heading" aria-busy={submitting || quoteBusy} aria-describedby={checkoutError ? "storefront-checkout-error" : "storefront-checkout-help"} onSubmit={(event) => void submitCheckout(event)} className="space-y-4">
                    <div>
                      <label htmlFor="buyer-name" className="text-sm font-medium text-gray-800">{isBangla ? "আপনার নাম" : "Your name"} <span aria-hidden="true">*</span></label>
                      <input id="buyer-name" required maxLength={100} autoComplete="name" value={buyer.customerName} onChange={(event) => updateBuyer("customerName", event.target.value)} aria-invalid={Boolean(fieldErrors.customerName)} aria-describedby={fieldErrors.customerName ? "buyer-name-error" : undefined} className={fieldClassName} />
                      {fieldErrors.customerName && <p id="buyer-name-error" className="mt-1 text-xs text-red-800">{fieldErrors.customerName}</p>}
                    </div>
                    <div>
                      <label htmlFor="buyer-phone" className="text-sm font-medium text-gray-800">{isBangla ? "ফোন নম্বর" : "Phone number"} <span aria-hidden="true">*</span></label>
                      <input id="buyer-phone" required type="tel" maxLength={20} autoComplete="tel" inputMode="tel" value={buyer.customerPhone} onChange={(event) => updateBuyer("customerPhone", event.target.value)} onBlur={(event) => { const canonical = normalizeBuyerPhone(event.target.value); if (canonical) updateBuyer("customerPhone", canonical); }} title={isBangla ? "01 দিয়ে শুরু হওয়া বাংলাদেশি মোবাইল নম্বর (+88/৮৮ ও বাংলা সংখ্যাও চলবে)।" : "Bangladesh mobile starting with 01 (+88/88 and Bangla digits also accepted)."} aria-invalid={Boolean(fieldErrors.customerPhone)} aria-describedby={fieldErrors.customerPhone ? "buyer-phone-error" : undefined} className={fieldClassName} />
                      {fieldErrors.customerPhone && <p id="buyer-phone-error" className="mt-1 text-xs text-red-800">{fieldErrors.customerPhone}</p>}
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="buyer-division" className="text-sm font-medium text-gray-800">{isBangla ? "বিভাগ (ঐচ্ছিক)" : "Division (optional)"}</label>
                        <input id="buyer-division" maxLength={100} autoComplete="address-level1" value={buyer.division} onChange={(event) => updateBuyer("division", event.target.value)} className={fieldClassName} />
                      </div>
                      <div>
                        <label htmlFor="buyer-district" className="text-sm font-medium text-gray-800">{isBangla ? "জেলা" : "District"} <span aria-hidden="true">*</span></label>
                        <input id="buyer-district" required maxLength={100} autoComplete="address-level2" value={buyer.district} onChange={(event) => updateBuyer("district", event.target.value)} aria-invalid={Boolean(fieldErrors.district)} aria-describedby={fieldErrors.district ? "buyer-district-error" : undefined} className={fieldClassName} />
                        {fieldErrors.district && <p id="buyer-district-error" className="mt-1 text-xs text-red-800">{fieldErrors.district}</p>}
                      </div>
                      <div>
                        <label htmlFor="buyer-upazila" className="text-sm font-medium text-gray-800">{isBangla ? "এলাকা / থানা / উপজেলা" : "Delivery area / thana / upazila"} <span aria-hidden="true">*</span></label>
                        <input id="buyer-upazila" required maxLength={100} value={buyer.upazila} onChange={(event) => updateBuyer("upazila", event.target.value)} aria-invalid={Boolean(fieldErrors.upazila)} aria-describedby={fieldErrors.upazila ? "buyer-upazila-error" : undefined} className={fieldClassName} />
                        {fieldErrors.upazila && <p id="buyer-upazila-error" className="mt-1 text-xs text-red-800">{fieldErrors.upazila}</p>}
                      </div>
                      <div>
                        <label htmlFor="buyer-zone" className="text-sm font-medium text-gray-800">{isBangla ? "এলাকা / জোন (ঐচ্ছিক)" : "Zone (optional)"}</label>
                        <input id="buyer-zone" maxLength={50} value={buyer.zone} onChange={(event) => updateBuyer("zone", event.target.value)} className={fieldClassName} />
                      </div>
                    </div>
                    <div>
                      <label htmlFor="buyer-street-address" className="text-sm font-medium text-gray-800">{isBangla ? "বিস্তারিত ঠিকানা" : "Street address"} <span aria-hidden="true">*</span></label>
                      <textarea id="buyer-street-address" required minLength={5} maxLength={500} autoComplete="street-address" rows={3} value={buyer.streetAddress} onChange={(event) => updateBuyer("streetAddress", event.target.value)} aria-invalid={Boolean(fieldErrors.streetAddress)} aria-describedby={fieldErrors.streetAddress ? "buyer-street-address-error" : undefined} className={fieldClassName} />
                      {fieldErrors.streetAddress && <p id="buyer-street-address-error" className="mt-1 text-xs text-red-800">{fieldErrors.streetAddress}</p>}
                    </div>
                    <label className="flex items-start gap-3 rounded-xl border border-gray-200 p-3 text-sm leading-6 text-gray-800">
                      <input id="buyer-consent" type="checkbox" required checked={buyer.consent} onChange={(event) => updateBuyer("consent", event.target.checked)} aria-invalid={Boolean(fieldErrors.consent)} aria-describedby={fieldErrors.consent ? "buyer-consent-error" : undefined} className="mt-1 h-4 w-4 rounded border-em-border-input text-em-violet-700 focus:ring-em-focus-light" />
                      <span>{isBangla
                        ? "আমি সম্মতি দিচ্ছি যে দোকানটি শুধুমাত্র এই ক্যাশ-অন-ডেলিভারি অর্ডার পূরণের জন্য আমার দেওয়া তথ্য পাবে। এটি মার্কেটিং সম্মতি নয়।"
                        : "I agree that this shop receives these details only to fulfil this cash-on-delivery order. This is not marketing consent."}</span>
                    </label>
                    {fieldErrors.consent && <p id="buyer-consent-error" className="text-xs text-red-800">{fieldErrors.consent}</p>}
                    {quote && (
                      <section aria-labelledby="storefront-review-heading" aria-describedby="storefront-quote-status" aria-busy={quoteBusy || quoteIsStale} className="em-storefront__review rounded-xl border p-4">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <h3 id="storefront-review-heading" className="text-sm font-bold">{isBangla ? "অর্ডার পর্যালোচনা" : "Review your order"}</h3>
                            <p className="mt-1 text-xs text-em-text-secondary">{quoteIsStale || quoteBusy
                              ? (isBangla ? "ঠিকানা বা ক্রেতার তথ্য বদলেছে — মোট আবার যাচাই হচ্ছে।" : "Your details changed, so this total is being checked again.")
                              : quoteConfirmed
                                ? (isBangla ? "এই মোটটি অর্ডারের জন্য নিশ্চিত করা হয়েছে।" : "This total is confirmed for this order.")
                              : (isBangla ? "এই মোট দোকানের সার্ভার থেকে এসেছে।" : "This total comes from the shop's server quote.")}</p>
                          </div>
                          <span className="shrink-0 text-xs font-semibold text-em-text-secondary">{isBangla ? "COD" : "COD"}</span>
                        </div>
                        <ul className="mt-3 space-y-1 text-xs text-em-text-secondary">
                          {quote.items.map((line) => <li key={`${line.product_id}:${line.variant_id ?? ""}`}>{isBangla && line.name_bn ? line.name_bn : line.name} × {line.quantity}</li>)}
                        </ul>
                         <div className="em-storefront__cart-summary mt-3 border-t border-em-border p-3 pt-3 text-sm">
                          <p>{isBangla ? "পণ্যের মোট" : "Items total"}: {formatMoney(quote.subtotal, language)}</p>
                          <p>{isBangla ? "ডেলিভারি" : "Delivery"}: {formatMoney(quote.delivery_fee, language)}{quote.delivery_zone ? ` · ${zoneLabel(quote.delivery_zone, isBangla)}` : ""}</p>
                          <p className="mt-1 text-base font-bold">{isBangla ? "সর্বমোট" : "Total"}: {formatMoney(quote.total, language)}</p>
                        </div>
                        <label className="mt-3 flex items-start gap-3 rounded-lg border border-em-border bg-white p-3 text-xs leading-5 text-em-text-primary">
                          <input
                            id="buyer-quote-confirmation"
                            type="checkbox"
                            checked={quoteConfirmed}
                            onChange={(event) => confirmDisplayedQuote(event.target.checked)}
                            disabled={quoteBusy || quoteIsStale}
                            aria-describedby="storefront-quote-confirmation-help"
                            className="mt-1 h-4 w-4 rounded border-em-border-input text-em-violet-700 focus:ring-em-focus-light"
                          />
                          <span id="storefront-quote-confirmation-help">{isBangla
                            ? "আমি এই পেজে দেখানো বর্তমান মোটটি পর্যালোচনা করে নিশ্চিত করছি।"
                            : "I reviewed and confirm the current total shown on this page."}</span>
                        </label>
                      </section>
                    )}
                    {checkoutError && <p id="storefront-checkout-error" role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm leading-5 text-red-900">{checkoutError}</p>}
                    {needsReconfirm && quote && (
                      /* P2-4: role=status already implies polite — an explicit
                         "assertive" contradicted it. One coherent (polite) policy:
                         the sibling checkoutError alert is the assertive channel. */
                      <p role="status" aria-live="polite" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm leading-5 text-amber-950">
                        {isBangla ? `নতুন মোট: ${formatMoney(quote.total, language)} — চাইলে এই বাটনে আবার নিশ্চিত করুন।` : `Updated total: ${formatMoney(quote.total, language)} — press the button again to confirm.`}
                      </p>
                    )}
                    <button type="submit" aria-busy={submitting} disabled={submitting || quoteBusy || (Boolean(quote && !quoteIsStale) && !quoteConfirmed)} className="min-h-12 w-full rounded-lg bg-em-violet-700 px-5 py-3 text-sm font-bold text-white hover:bg-em-violet-900 disabled:cursor-wait disabled:opacity-60">
                      {submitting
                        ? (isBangla ? "অর্ডার পাঠানো হচ্ছে…" : "Submitting order…")
                        : needsReconfirm && quote
                          ? (isBangla ? `নতুন মোট ${formatMoney(quote.total, language)} — নিশ্চিত করুন` : `Confirm new total ${formatMoney(quote.total, language)}`)
                          : quote && !quoteIsStale && !quoteConfirmed
                            ? (isBangla ? "বর্তমান মোট নিশ্চিত করুন" : "Confirm the current total")
                          : quote && !quoteIsStale
                            ? (isBangla ? `ক্যাশ অন ডেলিভারি অর্ডার করুন — মোট ${formatMoney(quote.total, language)} নিশ্চিত করুন` : `Confirm ${formatMoney(quote.total, language)} and place order`)
                            : (isBangla ? "ক্যাশ অন ডেলিভারি অর্ডার করুন — মোট যাচাই করে পর্যালোচনা করুন" : "Check total and review order")}
                    </button>
                    <p id="storefront-checkout-help" className="text-xs leading-5 text-gray-600">{isBangla ? "কোনো অনলাইন পেমেন্ট নেওয়া হবে না। দোকান প্রয়োজনে ফোন করে অর্ডার নিশ্চিত করবে।" : "No online payment will be taken. The shop may call to confirm when needed."}</p>
                  </form>
                </CardContent>
              </Card>
            </section>
          )}

          <section aria-label={isBangla ? "বিক্রেতাকে মেসেজ" : "Message the seller"} className="space-y-3">
            {!visibleOrder && (
              <button
                type="button"
                onClick={() => { setHandoffOpen((current) => !current); }}
                aria-expanded={handoffOpen}
                className="min-h-12 w-full rounded-xl border border-em-violet-700 bg-white px-5 py-3 text-sm font-bold text-em-violet-800 hover:bg-em-violet-50"
              >
                {isBangla ? "বেছে নেওয়া পণ্য নিয়ে বিক্রেতাকে মেসেজ করুন" : "Send your selection to the seller on Messenger"}
              </button>
            )}
            {handoffOpen && (
              <Card>
                <CardHeader><h2 className="text-lg font-bold">{isBangla ? "মেসেঞ্জারে পাঠান" : "Continue on Messenger"}</h2></CardHeader>
                <CardContent className="space-y-3 pb-6 text-sm text-gray-800">
                  <textarea readOnly value={cart.length > 0 ? handoffSummary : (isBangla ? "প্রথমে কার্টে পণ্য যোগ করুন।" : "Add products to your cart first.")} rows={Math.max(4, handoffLines.length * 4)} className={fieldClassName} aria-label={isBangla ? "কপি করার জন্য আপনার নির্বাচন" : "Your selection to copy"} />
                  {cart.length > 0 && (
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <button type="button" onClick={() => void copyHandoffAndOpen()} disabled={handoffLines.length === 0} className="min-h-11 flex-1 rounded-lg bg-em-violet-700 px-4 py-2 text-sm font-semibold text-white hover:bg-em-violet-900 disabled:opacity-60">
                        {handoff?.available
                          ? (isBangla ? "কপি করে মেসেঞ্জারে খুলুন" : "Copy selection & open Messenger")
                          : (isBangla ? "টেক্সট কপি করুন" : "Copy the text")}
                      </button>
                      {handoff?.available && handoff.mme_url && (
                        <a href={handoff.mme_url} target="_blank" rel="noreferrer" className="min-h-11 flex-1 rounded-lg border border-em-violet-700 px-4 py-2 text-center text-sm font-semibold text-em-violet-800 hover:bg-em-violet-50">
                          {isBangla ? "মেসেঞ্জার হাতে খুলুন" : "Open Messenger manually"}
                        </a>
                      )}
                    </div>
                  )}
                  {handoffCopied && (
                    <p role="status" className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-emerald-900">
                      {isBangla
                        ? "টেক্সট কপি হয়েছে। মেসেঞ্জারে পেস্ট করে পাঠান — এই পেজ থেকে মেসেজ স্বয়ংক্রিয়ভাবে যায় না।"
                        : "Copied. Paste and send it in Messenger — this page cannot send the message for you."}
                    </p>
                  )}
                  {handoffCopyFailed && (
                    <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">
                      {isBangla
                        ? "কপি করা যায়নি। উপরের লেখাটি নিজে সিলেক্ট করে কপি করুন, তারপর মেসেঞ্জারে পেস্ট করে পাঠান।"
                        : "Copy failed. Select the text above and copy it manually, then paste and send it in Messenger."}
                    </p>
                  )}
                  {!handoff?.available && (
                    <p className="text-xs text-gray-600">{isBangla ? "এই দোকানের মেসেঞ্জার লিংক এখন পাওয়া যায়নি — দোকানের ফেসবুক পেজ থেকে মেসেজ করুন।" : "This shop's Messenger link is unavailable right now — message them from their Facebook page."}</p>
                  )}
                </CardContent>
              </Card>
            )}
          </section>
        </>
      ) : null}

      {detailProduct && detailLocalized && (
        <div className="em-storefront__drawer fixed inset-0 z-[60] flex items-end justify-center bg-em-midnight-950/60 p-0 sm:items-center sm:p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) setDetailProductId(null); }}>
          <div ref={detailDialogRef} role="dialog" aria-modal="true" aria-labelledby="storefront-product-detail-heading" aria-describedby="storefront-product-detail-description" tabIndex={-1} className="max-h-[min(90dvh,760px)] w-full max-w-2xl overflow-y-auto rounded-t-3xl bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-3xl md:p-7">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-bold uppercase tracking-[0.14em] text-em-violet-700">{isBangla ? "লাইভ বিক্রির পণ্য" : "Live-sale product"}</p>
                <h2 id="storefront-product-detail-heading" className="mt-1 text-xl font-bold text-em-text-primary">{detailLocalized.name}</h2>
              </div>
              <button type="button" onClick={() => setDetailProductId(null)} className="min-h-11 min-w-11 rounded-lg border border-em-border text-xl text-em-text-primary" aria-label={isBangla ? "বিস্তারিত বন্ধ করুন" : "Close product details"}>×</button>
            </div>
            <div className="mt-5 grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div>
                {detailImages.length > 0 ? (
                  <div className="relative overflow-hidden rounded-2xl bg-em-bg-muted">
                    <img src={detailImages[Math.min(detailImageIndex, detailImages.length - 1)]} alt={`${detailLocalized.name} ${isBangla ? "ছবি" : "image"} ${Math.min(detailImageIndex, detailImages.length - 1) + 1}`} className="aspect-[4/3] w-full object-cover" />
                    {detailImages.length > 1 && (
                      <div className="absolute inset-x-0 bottom-3 flex justify-between px-3">
                        <button type="button" onClick={() => setDetailImageIndex((index) => (index - 1 + detailImages.length) % detailImages.length)} className="min-h-10 rounded-full bg-white/95 px-3 text-sm font-semibold text-em-text-primary shadow" aria-label={isBangla ? "আগের ছবি" : "Previous image"}>‹</button>
                        <span className="rounded-full bg-em-midnight-950/75 px-3 py-2 text-xs font-semibold text-white" aria-live="polite">{detailImageIndex + 1} / {detailImages.length}</span>
                        <button type="button" onClick={() => setDetailImageIndex((index) => (index + 1) % detailImages.length)} className="min-h-10 rounded-full bg-white/95 px-3 text-sm font-semibold text-em-text-primary shadow" aria-label={isBangla ? "পরের ছবি" : "Next image"}>›</button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex aspect-[4/3] items-center justify-center rounded-2xl bg-em-bg-muted text-sm text-em-text-secondary">{isBangla ? "ছবি নেই" : "No image provided"}</div>
                )}
                {detailImages.length > 1 && (
                  <div className="mt-3 flex gap-2 overflow-x-auto pb-1" aria-label={isBangla ? "ছবি বাছাই" : "Choose an image"}>
                    {detailImages.map((src, index) => (
                      <button
                        key={`${src}-thumbnail`}
                        type="button"
                        aria-label={isBangla ? `${index + 1} নম্বর ছবি দেখুন` : `Show image ${index + 1}`}
                        aria-current={detailImageIndex === index ? "true" : undefined}
                        onClick={() => setDetailImageIndex(index)}
                        className={`h-14 w-14 shrink-0 overflow-hidden rounded-lg border-2 ${detailImageIndex === index ? "border-em-violet-700" : "border-transparent"}`}
                      >
                        <img src={src} alt="" className="h-full w-full object-cover" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="min-w-0 space-y-4">
                <p id="storefront-product-detail-description" className="whitespace-pre-line text-sm leading-6 text-em-text-secondary">{detailLocalized.description || (isBangla ? "এই পণ্যের অতিরিক্ত বর্ণনা নেই।" : "No additional description was provided for this product.")}</p>
                <div className="rounded-xl bg-em-bg-muted p-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-em-text-secondary">{isBangla ? "দাম" : "Price"}</p>
                   <p className="mt-1 text-2xl font-bold text-em-text-primary">{detailPrice === null ? (detailNeedsVariant ? (isBangla ? "ভ্যারিয়েন্ট বেছে দাম দেখুন" : "Choose a variant to see price") : (isBangla ? "দাম পাওয়া যায়নি" : "Price unavailable")) : formatMoney(detailPrice, language)}</p>
                   <p className="mt-2 text-sm text-em-text-secondary">{detailStockLabel}</p>
                </div>
                {detailProduct.variants.length > 0 && (
                  <div role="radiogroup" aria-label={`${isBangla ? "ভ্যারিয়েন্ট" : "Variant"}: ${detailLocalized.name}`}>
                    <p className="text-sm font-semibold text-em-text-primary">{isBangla ? "ভ্যারিয়েন্ট বেছে নিন" : "Choose a variant"}</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {detailProduct.variants.map((variant) => {
                        const selected = detailVariantId === variant.id;
                        const unavailable = variant.available === false;
                        return <button key={variant.id} type="button" role="radio" aria-checked={selected} disabled={unavailable} onClick={() => { setSelectedVariants((current) => ({ ...current, [detailProduct.id]: variant.id })); setConfirmationFingerprint(null); }} className={`min-h-11 rounded-lg border px-3 py-2 text-sm font-medium ${selected ? "border-em-violet-700 bg-em-violet-50 text-em-violet-900" : "border-em-border bg-white text-em-text-primary"} ${unavailable ? "cursor-not-allowed opacity-50" : ""}`}>{variant.option_name}: {variant.option_value}</button>;
                      })}
                    </div>
                  </div>
                )}
                <button type="button" onClick={() => detailProduct && addToCart(detailProduct)} disabled={!detailProduct || detailProduct.hasUnsupportedVariants || detailPrice === null || detailSoldOut || (detailProduct.variants.length > 0 && !detailVariantId)} className="min-h-12 w-full rounded-xl bg-em-violet-700 px-4 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-50">
                  {detailSoldOut ? (isBangla ? "স্টক শেষ" : "Sold out") : (isBangla ? "কার্টে যোগ করুন" : "Add to cart")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {cart.length > 0 && !visibleOrder && !checkoutStarted && (
        <div className="em-storefront__mobile-cart sticky bottom-0 z-10 -mx-4 border-t p-3 backdrop-blur md:hidden">
          <button type="button" aria-controls="storefront-cart" onClick={() => document.getElementById("storefront-cart-heading")?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })} className="min-h-12 w-full rounded-xl bg-em-violet-700 px-4 text-sm font-bold text-white">
            {/* M12 pixel review: count only rows the totals/checkout actually
                include — stale/sold-out rows are remove-only, not orderable. */}
            {isBangla ? `কার্ট (${cartRows.reduce((n, r) => n + (r.product && !r.issue ? r.item.quantity : 0), 0)}) · ${displayTotal === null ? "…" : formatMoney(displayTotal, language)}` : `Cart (${cartRows.reduce((n, r) => n + (r.product && !r.issue ? r.item.quantity : 0), 0)}) · ${displayTotal === null ? "…" : formatMoney(displayTotal, language)}`}
          </button>
        </div>
      )}
    </main>
  );
}
