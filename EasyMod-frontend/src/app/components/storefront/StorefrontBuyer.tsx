import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { v4 as uuidv4 } from "uuid";
import {
  createStorefrontCheckout,
  createStorefrontQuote,
  getPublicStorefront,
  getPublicStorefrontProducts,
  getStorefrontMessagingHandoff,
  recordStorefrontJourneyEvents,
  resolveStorefrontHandoffContext,
  type StorefrontCheckoutPayload,
  type StorefrontCheckoutResult,
  type StorefrontDetails,
  type StorefrontMessagingHandoff,
  type StorefrontQuote,
} from "@/api/domains/storefront";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/components/ui/card";
import {
  buildHandoffSummary,
  clearStoredCart,
  copyTextToClipboard,
  getOrCreateVisitorId,
  getStorefrontErrorMessage,
  hashCheckoutPayload,
  loadStoredCart,
  localizedProductText,
  normalizePublicProductRows,
  productHasSoldOutVariants,
  readCampaignRef,
  readHandoffCode,
  readProductDeepLink,
  saveStoredCart,
  type DisplayStorefrontProduct,
  type StoredCartItem,
} from "./storefrontUtils";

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

const fieldClassName = "mt-1 min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600";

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
  return new Intl.NumberFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", {
    style: "currency",
    currency: "BDT",
    maximumFractionDigits: 2,
  }).format(value);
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
  const [needsReconfirm, setNeedsReconfirm] = useState(false);
  const [handoff, setHandoff] = useState<StorefrontMessagingHandoff | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffCopied, setHandoffCopied] = useState(false);
  const [contextRestored, setContextRestored] = useState(false);
  const [query, setQuery] = useState("");
  const requestIdentity = useRef<{ payloadHash: string; key: string } | null>(null);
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
        ));
      })
      .finally(() => { if (active) setLoading(false); });

    getStorefrontMessagingHandoff(slug)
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

  const productsById = useMemo(() => new Map(products.map((product) => [product.id, product])), [products]);

  const visibleProducts = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle || products.length <= 8) return products;
    return products.filter((product) => {
      const localized = localizedProductText(product, language);
      return `${localized.name} ${localized.description}`.toLowerCase().includes(needle);
    });
  }, [products, query, language]);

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
      document.getElementById(`product-${match.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      track("storefront_product_view", { product_id: match.id });
    }, 80);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkId, products]);

  const subtotal = useMemo(() => cart.reduce((sum, item) => {
    const product = productsById.get(item.productId);
    const price = product ? productPrice(product, item.variantId) : null;
    return sum + (price === null ? 0 : price * item.quantity);
  }, 0), [cart, productsById]);

  // Authoritative cart pricing (Stage F): every cart or area change re-quotes
  // server-side. Nothing below ever treats a client price as truth.
  useEffect(() => {
    if (!slug || cart.length === 0) { setQuote(null); return undefined; }
    let active = true;
    const timer = setTimeout(() => {
      createStorefrontQuote(slug, {
        items: cart.map((item) => ({
          product_id: item.productId,
          ...(item.variantId ? { variant_id: item.variantId } : {}),
          quantity: item.quantity,
        })),
        delivery_address: {
          ...(buyer.district.trim() ? { district: buyer.district.trim() } : {}),
          ...(buyer.upazila.trim() ? { area: buyer.upazila.trim() } : {}),
        },
      })
        .then((value) => { if (active) setQuote(value); })
        .catch(() => { if (active) setQuote(null); });
    }, 500);
    return () => { active = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, JSON.stringify(cart), buyer.district, buyer.upazila]);

  const checkoutStartedRef = useRef(false);
  const setCheckoutStarted = () => {
    if (checkoutStartedRef.current) return;
    checkoutStartedRef.current = true;
    track("storefront_checkout_started");
  };

  const updateBuyer = (key: keyof BuyerDetails, value: string | boolean) => {
    setBuyer((current) => ({ ...current, [key]: value }));
    if (key !== "consent") setCheckoutStarted();
    setOrder(null);
    setCheckoutError(null);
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
      return current.map((item) => itemKey(item) === key ? { ...item, quantity: item.quantity + 1 } : item);
    });
    setOrder(null);
    setCheckoutError(null);
  };

  const changeQuantity = (item: CartItem, quantity: number) => {
    if (!Number.isInteger(quantity) || quantity < 1) return;
    setCart((current) => current.map((entry) => itemKey(entry) === itemKey(item) ? { ...entry, quantity } : entry));
    setOrder(null);
    setCheckoutError(null);
  };

  const removeFromCart = (item: CartItem) => {
    setCart((current) => current.filter((entry) => itemKey(entry) !== itemKey(item)));
    setOrder(null);
    setCheckoutError(null);
  };

  const handoffLines = useMemo(() => cart.map((item) => {
    const product = productsById.get(item.productId);
    if (!product) return null;
    const localized = localizedProductText(product, language);
    const variant = item.variantId ? product.variants.find((entry) => entry.id === item.variantId) : undefined;
    const price = productPrice(product, item.variantId);
    return {
      productName: localized.name,
      optionLines: variant ? [`${variant.option_name}: ${variant.option_value}`] : [],
      quantity: item.quantity,
      priceLine: price === null ? undefined : (isBangla ? `দাম: ${formatMoney(price * item.quantity, language)}` : `Price: ${formatMoney(price * item.quantity, language)}`),
    };
  }).filter((line): line is NonNullable<typeof line> => line !== null), [cart, productsById, language, isBangla]);

  const handoffSummary = useMemo(
    () => (store ? buildHandoffSummary(store.title, handoffLines, isBangla) : ""),
    [store, handoffLines, isBangla],
  );

  const copyHandoffAndOpen = async () => {
    const copied = await copyTextToClipboard(handoffSummary);
    setHandoffCopied(copied);
    track("storefront_handoff_copied");
    if (copied && handoff?.available && handoff.mme_url) {
      window.open(handoff.mme_url, "_blank", "noopener,noreferrer");
    }
  };

  const submitCheckout = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !slug
      || cart.length === 0
      || !buyer.customerName.trim()
      || !buyer.customerPhone.trim()
      || !buyer.district.trim()
      || !buyer.upazila.trim()
      || !buyer.streetAddress.trim()
      || !buyer.consent
    ) {
      setCheckoutError(isBangla
        ? "নাম, ফোন, জেলা, এলাকা/থানা, বিস্তারিত ঠিকানা এবং সম্মতি পূরণ করে কার্টে পণ্য যোগ করুন।"
        : "Enter your name, phone, district, delivery area/thana and street address, add a cart item, and give the required consent.");
      return;
    }
    if (!/^01[3-9]\d{8}$/.test(buyer.customerPhone.trim())) {
      setCheckoutError(isBangla
        ? "সঠিক ১১ সংখ্যার বাংলাদেশি মোবাইল নম্বর দিন (01 দিয়ে শুরু)।"
        : "Enter a valid 11-digit Bangladesh mobile number starting with 01.");
      return;
    }
    if (buyer.streetAddress.trim().length < 5) {
      setCheckoutError(isBangla
        ? "বিস্তারিত ঠিকানায় অন্তত ৫টি অক্ষর লিখুন।"
        : "Enter at least 5 characters for the street address.");
      return;
    }

    const payload: StorefrontCheckoutPayload = {
      customer_name: buyer.customerName.trim(),
      customer_phone: buyer.customerPhone.trim(),
      delivery_address: {
        ...(buyer.division.trim() ? { division: buyer.division.trim() } : {}),
        district: buyer.district.trim(),
        upazila: buyer.upazila.trim(),
        area: buyer.upazila.trim(),
        street_address: buyer.streetAddress.trim(),
        ...(buyer.zone.trim() ? { zone: buyer.zone.trim() } : {}),
      },
      consent: true,
      items: cart.map((item) => ({
        product_id: item.productId,
        ...(item.variantId ? { variant_id: item.variantId } : {}),
        quantity: item.quantity,
      })),
      ...(campaignRef ? { campaign_ref: campaignRef } : {}),
      ...(ctxCode ? { ctx: ctxCode } : {}),
      ...(quote ? { expected_total: quote.total } : {}),
    };

    setSubmitting(true);
    setCheckoutError(null);
    try {
      const payloadHash = await hashCheckoutPayload({ slug, payload });
      const existing = requestIdentity.current;
      const key = existing?.payloadHash === payloadHash ? existing.key : uuidv4();
      requestIdentity.current = { payloadHash, key };
      const placed = await createStorefrontCheckout(slug, payload, key);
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
        setCheckoutError(isBangla
          ? "দাম বা ডেলিভারি চার্জ পরিবর্তন হয়েছে। নতুন মোট টাকার অঙ্ক দেখে আবার নিশ্চিত করুন।"
          : "A price or delivery charge changed. Review the updated total and confirm again.");
        try {
          const refreshed = await createStorefrontQuote(slug, {
            items: payload.items,
            delivery_address: payload.delivery_address,
          });
          setQuote(refreshed);
        } catch {
          /* the next cart edit retries the quote */
        }
      } else {
        setCheckoutError(getStorefrontErrorMessage(
          checkoutFailure,
          isBangla ? "অর্ডার পাঠানো যায়নি। একই তথ্য দিয়ে আবার চেষ্টা করুন।" : "Your order could not be submitted. Retry with the same details.",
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
  const displayTotal = quoteTotal ?? (feeIsFlat ? subtotal + Number(flatFee) : null);
  const cartHasSoldOut = cart.some((item) => {
    const product = productsById.get(item.productId);
    if (!product) return false;
    if (item.variantId) return product.variants.some((v) => v.id === item.variantId && v.available === false);
    return product.available === false;
  });

  return (
    <main className="mx-auto w-full max-w-5xl space-y-6 p-4 pb-28 md:p-8">
      {loading ? (
        <p role="status" aria-live="polite" className="py-16 text-center text-sm text-gray-600">{isBangla ? "স্টোরফ্রন্ট লোড হচ্ছে…" : "Loading storefront…"}</p>
      ) : loadError ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-5 text-sm leading-6 text-red-900">{loadError}</div>
      ) : store ? (
        <>
          <header className="overflow-hidden rounded-2xl border border-gray-200 bg-white">
            <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center md:p-8">
              {store.logo_url && <img src={store.logo_url} alt={`${store.title} logo`} className="h-20 w-20 rounded-xl object-cover" />}
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold uppercase tracking-[0.14em] text-blue-700">{isBangla ? "ক্যাশ অন ডেলিভারি" : "Cash on delivery"}</p>
                <h1 className="mt-2 text-2xl font-bold text-gray-900 md:text-3xl">{store.title}</h1>
                {store.description && <p className="mt-2 max-w-3xl whitespace-pre-line text-sm leading-6 text-gray-600">{store.description}</p>}
              </div>
            </div>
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
            <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
              <h2 id="storefront-catalog-heading" className="text-xl font-bold text-gray-900">{isBangla ? "পণ্য বেছে নিন" : "Choose products"}</h2>
              {products.length > 8 && (
                <label className="text-sm text-gray-700">
                  <span className="sr-only">{isBangla ? "পণ্য খুঁজুন" : "Search products"}</span>
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={isBangla ? "পণ্য খুঁজুন…" : "Search…"}
                    className="min-h-11 w-44 rounded-lg border border-gray-300 px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  />
                </label>
              )}
            </div>
            {visibleProducts.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gray-300 bg-white p-6 text-sm text-gray-600">{isBangla ? "এই স্টোরে এখন কোনো পণ্য নেই।" : "There are no products in this storefront right now."}</p>
            ) : (
              <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {visibleProducts.map((product) => {
                  const localized = localizedProductText(product, language);
                  const variantId = selectedVariants[product.id];
                  const currentPrice = productPrice(product, variantId);
                  const chosenVariant = variantId ? product.variants.find((entry) => entry.id === variantId) : undefined;
                  const soldOut = Boolean(chosenVariant?.available === false)
                    || (product.variants.length === 0 && product.available === false);
                  const canAdd = !product.hasUnsupportedVariants
                    && (product.variants.length === 0 || Boolean(variantId))
                    && currentPrice !== null
                    && !soldOut;
                  const image = product.image_url || product.images?.[0];
                  const allSoldOut = productHasSoldOutVariants(product);
                  return (
                    <li key={product.id} id={`product-${product.id}`}
                      className={`scroll-mt-4 rounded-2xl transition-shadow duration-300 ${highlightedProduct === product.id ? "ring-2 ring-blue-600 ring-offset-2" : ""}`}>
                      <Card className="h-full overflow-hidden">
                        {image && (
                          <div className={product.images.length > 1 ? "flex snap-x snap-mandatory overflow-x-auto" : ""}>
                            {(product.images.length > 1 ? product.images.slice(0, 3) : [image]).map((src, i) => (
                              <img key={`${src}-${i}`} src={src} alt={i === 0 ? "" : `${localized.name} ${i + 1}`} className={`aspect-[4/3] bg-gray-100 object-cover ${product.images.length > 1 ? "w-full shrink-0 snap-center" : "w-full"}`} loading="lazy" />
                            ))}
                          </div>
                        )}
                        <CardHeader className="gap-2">
                          <CardTitle className="text-base font-semibold text-gray-900">{localized.name}</CardTitle>
                          {localized.description && <p className="text-sm leading-5 text-gray-600">{localized.description}</p>}
                          <p className="text-sm font-semibold text-gray-900">
                            {currentPrice === null
                              ? (isBangla ? "দাম পাওয়া যায়নি" : "Price unavailable")
                              : formatMoney(currentPrice, language)}
                          </p>
                        </CardHeader>
                        <CardContent className="space-y-3 pb-6">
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
                                        if (variantId !== variant.id) track("storefront_product_view", { product_id: product.id, variant_id: variant.id });
                                      }}
                                      className={`min-h-11 rounded-lg border px-3 py-2 text-sm font-medium ${selected ? "border-blue-700 bg-blue-50 text-blue-900" : "border-gray-300 bg-white text-gray-800"} ${unavailable ? "cursor-not-allowed border-gray-200 bg-gray-50 text-gray-400 line-through" : "hover:border-blue-500"}`}
                                    >
                                      {variant.option_name}: {variant.option_value}
                                      <span className="ml-1 text-xs opacity-80">
                                        {Number.isFinite(Number(variant.price)) ? `· ${formatMoney(Number(variant.price), language)}` : `· ${isBangla ? "দাম নেই" : "no price"}`}
                                      </span>
                                      {unavailable && <span className="ml-1 text-xs font-semibold">{isBangla ? "শেষ" : "sold out"}</span>}
                                    </button>
                                  );
                                })}
                              </div>
                              {product.available === null && (
                                <p className="mt-1 text-xs text-gray-500">{isBangla ? "স্টক দোকানের কাছে নিশ্চিত করুন" : "Stock confirmed by the shop"}</p>
                              )}
                            </div>
                          )}
                          {product.hasUnsupportedVariants && <p className="text-xs text-amber-800">{isBangla ? "এই পণ্যের ভ্যারিয়েন্ট বেছে নেওয়া যাচ্ছে না।" : "This product has variants that are not available for selection."}</p>}
                          <button type="button" onClick={() => addToCart(product)} disabled={!canAdd} className="min-h-11 w-full rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50">
                            {soldOut && isBangla ? "স্টক শেষ" : soldOut ? "Sold out" : (isBangla ? "কার্টে যোগ করুন" : "Add to cart")}
                          </button>
                          {(allSoldOut || !canAdd) && (handoff?.available ?? false) && (
                            <button type="button" onClick={() => { setHandoffOpen(true); }} className="min-h-11 w-full rounded-lg border border-blue-700 bg-white px-4 py-2 text-sm font-semibold text-blue-800 hover:bg-blue-50">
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
            <section aria-labelledby="storefront-cart-heading" className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
              <Card>
                <CardHeader><CardTitle id="storefront-cart-heading" className="text-lg">{isBangla ? "আপনার কার্ট" : "Your cart"}</CardTitle></CardHeader>
                <CardContent className="space-y-4 pb-6">
                  <ul className="divide-y divide-gray-200">
                    {cart.map((item) => {
                      const product = productsById.get(item.productId);
                      if (!product) return null;
                      const localized = localizedProductText(product, language);
                      const variant = item.variantId ? product.variants.find((entry) => entry.id === item.variantId) : undefined;
                      return (
                        <li key={itemKey(item)} className="flex flex-wrap items-center gap-3 py-4 first:pt-0">
                          <div className="min-w-0 flex-1">
                            <p className="font-medium text-gray-900">{localized.name}</p>
                            {variant && <p className="text-xs text-gray-600">{variant.option_name}: {variant.option_value}</p>}
                            <p className="mt-1 text-sm text-gray-700">{formatMoney(productPrice(product, item.variantId) ?? 0, language)} {isBangla ? "প্রতিটি" : "each"}</p>
                          </div>
                          <div className="flex items-center gap-1" role="group" aria-label={`${isBangla ? "পরিমাণ" : "Quantity"}: ${localized.name}`}>
                            <button type="button" onClick={() => item.quantity > 1 ? changeQuantity(item, item.quantity - 1) : removeFromCart(item)} className="min-h-11 min-w-11 rounded-lg border border-gray-300 text-lg font-bold text-gray-700" aria-label={isBangla ? "কমান" : "Decrease"}>−</button>
                            <span className="min-w-8 text-center text-sm font-semibold text-gray-900">{item.quantity}</span>
                            <button type="button" onClick={() => changeQuantity(item, Math.min(99, item.quantity + 1))} className="min-h-11 min-w-11 rounded-lg border border-gray-300 text-lg font-bold text-gray-700" aria-label={isBangla ? "বাড়ান" : "Increase"}>+</button>
                          </div>
                          <button type="button" onClick={() => removeFromCart(item)} className="min-h-10 rounded-lg px-2 text-sm font-semibold text-red-700 underline underline-offset-4">
                            {isBangla ? "সরান" : "Remove"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {cartHasSoldOut && (
                    <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
                      {isBangla ? "কার্টে কিছু পণ্যের স্টক শেষ — সেগুলো সরিয়ে দিন অথবা বিক্রেতাকে মেসেজ করুন।" : "Some cart items are sold out — remove them or message the seller."}
                    </p>
                  )}
                  <div className="rounded-lg bg-gray-50 p-3 text-sm leading-5 text-gray-700">
                    <p>{isBangla ? "পণ্যের মোট" : "Items total"}: {formatMoney(subtotal, language)}</p>
                    <p>{isBangla ? "ডেলিভারি চার্জ" : "Delivery charge"}: {quote
                      ? `${formatMoney(quote.delivery_fee, language)}${quote.delivery_zone ? ` (${isBangla ? "এলাকা" : "zone"}: ${zoneLabel(quote.delivery_zone, isBangla)})` : ""}`
                      : (isBangla ? "ঠিকানা লিখলে নিশ্চিত হবে" : "confirmed when you enter your area")}</p>
                    <p className="mt-1 font-semibold">{isBangla ? "সর্বমোট" : "Total"}: {displayTotal === null ? (isBangla ? "নিশ্চিত হচ্ছে…" : "calculating…") : formatMoney(displayTotal, language)}</p>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle className="text-lg">{isBangla ? "ডেলিভারির তথ্য" : "Delivery details"}</CardTitle></CardHeader>
                <CardContent className="pb-6">
                  <form onSubmit={(event) => void submitCheckout(event)} className="space-y-4">
                    <div>
                      <label htmlFor="buyer-name" className="text-sm font-medium text-gray-800">{isBangla ? "আপনার নাম" : "Your name"} <span aria-hidden="true">*</span></label>
                      <input id="buyer-name" required maxLength={100} autoComplete="name" value={buyer.customerName} onChange={(event) => updateBuyer("customerName", event.target.value)} className={fieldClassName} />
                    </div>
                    <div>
                      <label htmlFor="buyer-phone" className="text-sm font-medium text-gray-800">{isBangla ? "ফোন নম্বর" : "Phone number"} <span aria-hidden="true">*</span></label>
                      <input id="buyer-phone" required type="tel" minLength={11} maxLength={11} pattern="01[3-9][0-9]{8}" title="Enter an 11-digit Bangladesh mobile number starting with 01." autoComplete="tel" value={buyer.customerPhone} onChange={(event) => updateBuyer("customerPhone", event.target.value)} className={fieldClassName} />
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="buyer-division" className="text-sm font-medium text-gray-800">{isBangla ? "বিভাগ (ঐচ্ছিক)" : "Division (optional)"}</label>
                        <input id="buyer-division" maxLength={100} autoComplete="address-level1" value={buyer.division} onChange={(event) => updateBuyer("division", event.target.value)} className={fieldClassName} />
                      </div>
                      <div>
                        <label htmlFor="buyer-district" className="text-sm font-medium text-gray-800">{isBangla ? "জেলা" : "District"} <span aria-hidden="true">*</span></label>
                        <input id="buyer-district" required maxLength={100} autoComplete="address-level2" value={buyer.district} onChange={(event) => updateBuyer("district", event.target.value)} className={fieldClassName} />
                      </div>
                      <div>
                        <label htmlFor="buyer-upazila" className="text-sm font-medium text-gray-800">{isBangla ? "এলাকা / থানা / উপজেলা" : "Delivery area / thana / upazila"} <span aria-hidden="true">*</span></label>
                        <input id="buyer-upazila" required maxLength={100} value={buyer.upazila} onChange={(event) => updateBuyer("upazila", event.target.value)} className={fieldClassName} />
                      </div>
                      <div>
                        <label htmlFor="buyer-zone" className="text-sm font-medium text-gray-800">{isBangla ? "এলাকা / জোন (ঐচ্ছিক)" : "Zone (optional)"}</label>
                        <input id="buyer-zone" maxLength={50} value={buyer.zone} onChange={(event) => updateBuyer("zone", event.target.value)} className={fieldClassName} />
                      </div>
                    </div>
                    <div>
                      <label htmlFor="buyer-street-address" className="text-sm font-medium text-gray-800">{isBangla ? "বিস্তারিত ঠিকানা" : "Street address"} <span aria-hidden="true">*</span></label>
                      <textarea id="buyer-street-address" required minLength={5} maxLength={500} autoComplete="street-address" rows={3} value={buyer.streetAddress} onChange={(event) => updateBuyer("streetAddress", event.target.value)} className={fieldClassName} />
                    </div>
                    <label className="flex items-start gap-3 rounded-xl border border-gray-200 p-3 text-sm leading-6 text-gray-800">
                      <input type="checkbox" required checked={buyer.consent} onChange={(event) => updateBuyer("consent", event.target.checked)} className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-700 focus:ring-blue-600" />
                      <span>{isBangla
                        ? "আমি সম্মতি দিচ্ছি যে দোকানটি শুধুমাত্র এই ক্যাশ-অন-ডেলিভারি অর্ডার পূরণের জন্য আমার দেওয়া তথ্য পাবে। এটি মার্কেটিং সম্মতি নয়।"
                        : "I agree that this shop receives these details only to fulfil this cash-on-delivery order. This is not marketing consent."}</span>
                    </label>
                    {checkoutError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm leading-5 text-red-900">{checkoutError}</p>}
                    {needsReconfirm && quote && (
                      <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm leading-5 text-amber-950">
                        {isBangla ? `নতুন মোট: ${formatMoney(quote.total, language)} — চাইলে এই বাটনে আবার নিশ্চিত করুন।` : `Updated total: ${formatMoney(quote.total, language)} — press the button again to confirm.`}
                      </p>
                    )}
                    <button type="submit" disabled={submitting} className="min-h-12 w-full rounded-lg bg-emerald-700 px-5 py-3 text-sm font-bold text-white hover:bg-emerald-800 disabled:cursor-wait disabled:opacity-60">
                      {submitting
                        ? (isBangla ? "অর্ডার পাঠানো হচ্ছে…" : "Submitting order…")
                        : needsReconfirm && quote
                          ? (isBangla ? `নতুন মোট ${formatMoney(quote.total, language)} — নিশ্চিত করুন` : `Confirm new total ${formatMoney(quote.total, language)}`)
                          : (isBangla ? "ক্যাশ অন ডেলিভারি অর্ডার করুন" : "Place cash-on-delivery order")}
                    </button>
                    <p className="text-xs leading-5 text-gray-600">{isBangla ? "কোনো অনলাইন পেমেন্ট নেওয়া হবে না। দোকান প্রয়োজনে ফোন করে অর্ডার নিশ্চিত করবে।" : "No online payment will be taken. The shop may call to confirm when needed."}</p>
                  </form>
                </CardContent>
              </Card>
            </section>
          )}

          {visibleOrder && (
            <section aria-labelledby="storefront-order-heading" role="status" aria-live="polite" aria-atomic="true">
              <Card className="border-emerald-300">
                <CardHeader>
                  <CardTitle id="storefront-order-heading" className="text-lg text-emerald-950">
                    {isBangla ? `অর্ডার নিশ্চিত — ${visibleOrder.order_number}` : `Order confirmed — ${visibleOrder.order_number}`}
                  </CardTitle>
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
                    <p>
                      {isBangla ? "অর্ডার ট্র্যাক করতে এই লিংক সংরক্ষণ করুন: " : "Save this link to track your order: "}
                      <a className="font-semibold break-all text-emerald-800 underline underline-offset-4" href={visibleOrder.receipt_path}>
                        {new URL(visibleOrder.receipt_path, window.location.origin).href}
                      </a>
                    </p>
                  )}
                  <p className="text-xs leading-5 text-emerald-900">
                    {isBangla
                      ? "এখনো কোনো পেমেন্ট নেওয়া হয়নি এবং কোনো কুরিয়ার বুকিং স্বয়ংক্রিয় নয়। দোকান দরকার হলে আপনাকে কল করবে।"
                      : "No payment has been taken and courier booking is not automatic. The shop will call you if needed."}
                  </p>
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
                className="min-h-12 w-full rounded-xl border border-blue-700 bg-white px-5 py-3 text-sm font-bold text-blue-800 hover:bg-blue-50"
              >
                {isBangla ? "বেছে নেওয়া পণ্য নিয়ে বিক্রেতাকে মেসেজ করুন" : "Send your selection to the seller on Messenger"}
              </button>
            )}
            {handoffOpen && (
              <Card>
                <CardHeader><CardTitle className="text-lg">{isBangla ? "মেসেঞ্জারে পাঠান" : "Continue on Messenger"}</CardTitle></CardHeader>
                <CardContent className="space-y-3 pb-6 text-sm text-gray-800">
                  <textarea readOnly value={cart.length > 0 ? handoffSummary : (isBangla ? "প্রথমে কার্টে পণ্য যোগ করুন।" : "Add products to your cart first.")} rows={Math.max(4, handoffLines.length * 4)} className={fieldClassName} aria-label={isBangla ? "কপি করার জন্য আপনার নির্বাচন" : "Your selection to copy"} />
                  {cart.length > 0 && (
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <button type="button" onClick={() => void copyHandoffAndOpen()} disabled={handoffLines.length === 0} className="min-h-11 flex-1 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-60">
                        {handoff?.available
                          ? (isBangla ? "কপি করে মেসেঞ্জারে খুলুন" : "Copy selection & open Messenger")
                          : (isBangla ? "টেক্সট কপি করুন" : "Copy the text")}
                      </button>
                      {handoff?.available && handoff.mme_url && (
                        <a href={handoff.mme_url} target="_blank" rel="noreferrer" className="min-h-11 flex-1 rounded-lg border border-blue-700 px-4 py-2 text-center text-sm font-semibold text-blue-800 hover:bg-blue-50">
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
                  {!handoff?.available && (
                    <p className="text-xs text-gray-600">{isBangla ? "এই দোকানের মেসেঞ্জার লিংক এখন পাওয়া যায়নি — দোকানের ফেসবুক পেজ থেকে মেসেজ করুন।" : "This shop's Messenger link is unavailable right now — message them from their Facebook page."}</p>
                  )}
                </CardContent>
              </Card>
            )}
          </section>
        </>
      ) : null}

      {cart.length > 0 && !visibleOrder && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-gray-200 bg-white/95 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur md:hidden">
          <button type="button" onClick={() => document.getElementById("storefront-cart-heading")?.scrollIntoView({ behavior: "smooth" })} className="min-h-12 w-full rounded-xl bg-blue-700 px-4 text-sm font-bold text-white">
            {isBangla ? `কার্ট (${cart.reduce((n, item) => n + item.quantity, 0)}) · ${displayTotal === null ? "…" : formatMoney(displayTotal, language)}` : `Cart (${cart.reduce((n, item) => n + item.quantity, 0)}) · ${displayTotal === null ? "…" : formatMoney(displayTotal, language)}`}
          </button>
        </div>
      )}
    </main>
  );
}
