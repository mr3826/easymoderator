import type { Product } from "@/api/types/product";
import type { StorefrontManageRecord, StorefrontPublicProduct, StorefrontVariant } from "@/api/domains/storefront";

export interface SelectableCatalogVariant {
  id: string;
  label: string;
}

export interface DisplayStorefrontProduct extends StorefrontPublicProduct {
  id: string;
  name: string;
  variants: StorefrontVariant[];
  hasUnsupportedVariants: boolean;
  available?: boolean | null;
}

/**
 * Single source of truth for "the storefront page is published" (Task 7
 * review): the hub card and the manager previously kept duplicate chains and
 * could drift. Any persisted publication signal counts; a null record or the
 * absence of every signal is NOT published.
 */
export function isStorefrontPublished(record: StorefrontManageRecord | null | undefined): boolean {
  return Boolean(record?.is_published ?? record?.published ?? record?.published_at ?? record?.status === "published");
}

export function productHasSoldOutVariants(product: DisplayStorefrontProduct): boolean {
  return product.variants.length > 0
    && product.variants.every((variant) => variant.available === false);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function getSelectableCatalogVariants(product: Product): {
  variants: SelectableCatalogVariant[];
  hasUnsupportedVariants: boolean;
} {
  const relationalVariants = (product as Product & { product_variants?: unknown[] }).product_variants;
  const source = Array.isArray(relationalVariants)
    ? relationalVariants
    : Array.isArray(product.variants) ? product.variants : [];
  const variants = source.flatMap((value) => {
    if (!isObject(value) || typeof value.id !== "string") return [];
    const optionName = typeof value.option_name === "string"
      ? value.option_name
      : typeof value.name === "string" ? value.name : "Option";
    const optionValue = typeof value.option_value === "string"
      ? value.option_value
      : typeof value.value === "string" ? value.value : "";
    return [{ id: value.id, label: [optionName, optionValue].filter(Boolean).join(": ") }];
  });

  return {
    variants,
    hasUnsupportedVariants: source.length > 0 && variants.length !== source.length,
  };
}

export function normalizePublicProductRows(rows: StorefrontPublicProduct[]): DisplayStorefrontProduct[] {
  const products = new Map<string, DisplayStorefrontProduct>();
  const variantRows: StorefrontPublicProduct[] = [];

  for (const row of rows) {
    if (row.product_id && row.option_name && row.option_value) {
      variantRows.push(row);
      continue;
    }

    const id = row.id;
    const rawVariants = Array.isArray(row.variants) ? row.variants as unknown[] : [];
    const variants = rawVariants.flatMap((value) => {
      if (!isObject(value) || typeof value.id !== "string") return [];
      return [{
        id: value.id,
        option_name: typeof value.option_name === "string" ? value.option_name : "Option",
        option_value: typeof value.option_value === "string" ? value.option_value : "",
        price: typeof value.price === "number" || typeof value.price === "string" ? value.price : row.price ?? 0,
        available: value.available === true || value.available === false ? value.available : null,
      }];
    });
    const hasUnsupportedVariants = rawVariants.length > 0 && variants.length !== rawVariants.length;

    products.set(id, {
      ...row,
      id,
      name: row.name || row.name_en || row.name_bn || "",
      variants,
      available: row.available === true || row.available === false ? row.available : null,
      hasUnsupportedVariants,
    });
  }

  for (const row of variantRows) {
    const productId = row.product_id!;
    const existing = products.get(productId);
    const variant: StorefrontVariant = {
      id: row.id,
      option_name: row.option_name!,
      option_value: row.option_value!,
      price: row.price ?? 0,
      available: row.available === true || row.available === false ? row.available : null,
    };

    if (existing) {
      if (!existing.variants.some((candidate) => candidate.id === variant.id)) {
        existing.variants = [...existing.variants, variant];
      }
      continue;
    }

    products.set(productId, {
      ...row,
      id: productId,
      name: row.name || row.name_en || row.name_bn || "",
      price: row.product_price,
      variants: [variant],
      hasUnsupportedVariants: false,
    });
  }

  return [...products.values()].filter((product) => product.name.trim().length > 0);
}

export function localizedProductText(
  product: Pick<StorefrontPublicProduct, "name" | "name_en" | "name_bn" | "description" | "description_en" | "description_bn">,
  language: string,
): { name: string; description: string } {
  const isBangla = language.toLowerCase().startsWith("bn");
  const name = (isBangla ? product.name_bn : product.name_en) || product.name || product.name_en || product.name_bn || "";
  const description = (isBangla ? product.description_bn : product.description_en)
    || product.description
    || product.description_en
    || product.description_bn
    || "";
  return { name, description };
}

export function productSearchText(product: StorefrontPublicProduct): string {
  return [
    product.name,
    product.name_en,
    product.name_bn,
    product.description,
    product.description_en,
    product.description_bn,
  ].filter((value): value is string => typeof value === "string").join(" ").toLowerCase();
}

export function getStorefrontErrorCode(error: unknown): string | undefined {
  if (!isObject(error)) return undefined;
  if (typeof error.code === "string") return error.code;
  const response = isObject(error.response) ? error.response : undefined;
  const data = response && isObject(response.data) ? response.data : undefined;
  const nested = data && isObject(data.error) ? data.error : undefined;
  return typeof nested?.code === "string" ? nested.code : undefined;
}

export function getStorefrontErrorStatus(error: unknown): number | undefined {
  if (!isObject(error)) return undefined;
  if (typeof error.statusCode === "number") return error.statusCode;
  if (typeof error.status === "number") return error.status;
  const response = isObject(error.response) ? error.response : undefined;
  if (typeof response?.statusCode === "number") return response.statusCode;
  return typeof response?.status === "number" ? response.status : undefined;
}

interface LocalizedSystemMessage {
  bn: string;
  en: string;
}

// P1-3: every mapped system-error branch must speak the buyer/merchant locale —
// a Bangla page can never surface a hardcoded English server-shape message.
const SYSTEM_ERROR_MESSAGES: Record<"rate" | "unpublished" | "stock" | "price" | "product" | "conflict" | "badRequest", LocalizedSystemMessage> = {
  rate: {
    en: "Too many requests were received. Wait a moment before trying again.",
    bn: "অনেকগুলো অনুরোধ এসেছে। একটু পরে আবার চেষ্টা করুন।",
  },
  unpublished: {
    en: "This storefront is unpublished or is no longer available.",
    bn: "এই স্টোরফ্রন্ট আনপাবলিশ বা আর পাওয়া যাচ্ছে না।",
  },
  stock: {
    en: "Stock changed while you were checking out. Review the cart and try again.",
    bn: "আপনার চেকআউটের সময় স্টক পরিবর্তন হয়েছে। কার্ট পর্যালোচনা করে আবার চেষ্টা করুন।",
  },
  price: {
    en: "A product price changed. Review the current storefront prices and try again.",
    bn: "একটি পণ্যের দাম পরিবর্তন হয়েছে। বর্তমান দামগুলো দেখে আবার চেষ্টা করুন।",
  },
  product: {
    en: "A product in this cart is no longer available in this storefront. Refresh the page and review your cart.",
    bn: "এই কার্টের একটি পণ্য আর এই স্টোরফ্রন্টে নেই। পেজ রিফ্রেশ করে কার্ট পর্যালোচনা করুন।",
  },
  conflict: {
    en: "The cart could not be confirmed because product availability or price changed. Review the cart and try again.",
    bn: "পণ্যের স্টক বা দাম পরিবর্তনের কারণে কার্ট নিশ্চিত করা যায়নি। কার্ট পর্যালোচনা করে আবার চেষ্টা করুন।",
  },
  badRequest: {
    en: "The request could not be accepted. Check the highlighted details and try again.",
    bn: "অনুরোধটি গ্রহণ করা যায়নি। হাইলাইট করা তথ্য দেখে আবার চেষ্টা করুন।",
  },
};

function localizedSystemMessage(key: keyof typeof SYSTEM_ERROR_MESSAGES, lang?: string): string {
  const entry = SYSTEM_ERROR_MESSAGES[key];
  return lang && lang.toLowerCase().startsWith("bn") ? entry.bn : entry.en;
}

export function formatStorefrontMoney(value: number, language: string): string {
  return new Intl.NumberFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", {
    style: "currency",
    currency: "BDT",
    maximumFractionDigits: 2,
  }).format(value);
}

export function getStorefrontErrorMessage(error: unknown, fallback: string, lang?: string): string {
  const status = getStorefrontErrorStatus(error);
  const code = getStorefrontErrorCode(error)?.toUpperCase() ?? "";
  const message = isObject(error) && typeof error.message === "string" ? error.message : fallback;

  if (status === 429 || code.includes("RATE_LIMIT")) {
    return localizedSystemMessage("rate", lang);
  }
  if (code.includes("UNPUBLISHED") || code.includes("NOT_PUBLISHED")) {
    return localizedSystemMessage("unpublished", lang);
  }
  if (code.includes("STOCK") || code.includes("OUT_OF_STOCK")) {
    return localizedSystemMessage("stock", lang);
  }
  if (code.includes("PRICE")) {
    return localizedSystemMessage("price", lang);
  }
  if (
    code.includes("INVALID_PRODUCT")
    || code.includes("PRODUCT_NOT_SELECTED")
    || code.includes("PRODUCT_NOT_FOUND")
    || (code.includes("PRODUCT") && code.includes("INVALID"))
  ) {
    return localizedSystemMessage("product", lang);
  }
  if (status === 404) return localizedSystemMessage("unpublished", lang);
  if (status === 409) {
    return localizedSystemMessage("conflict", lang);
  }
  if (status === 400) {
    return message || localizedSystemMessage("badRequest", lang);
  }
  return message;
}

// ── Live-shopping buyer helpers (Commerce OS) ────────────────────────────────
// Browser storage is a convenience only: every reader/writer degrades silently
// so a blocked-storage Facebook in-app browser still gets a working page.

const CART_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredCartItem {
  productId: string;
  variantId?: string;
  quantity: number;
}

export function loadStoredCart(slug: string): StoredCartItem[] {
  try {
    const raw = window.localStorage.getItem(`em-storefront-cart:${slug}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { savedAt?: number; items?: unknown };
    if (!parsed || typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > CART_TTL_MS) return [];
    if (!Array.isArray(parsed.items)) return [];
    return parsed.items.filter((item): item is StoredCartItem => (
      item !== null && typeof item === "object"
      && typeof (item as StoredCartItem).productId === "string"
      && typeof (item as StoredCartItem).quantity === "number"
    )).slice(0, 50);
  } catch {
    return [];
  }
}

export function saveStoredCart(slug: string, items: StoredCartItem[]): void {
  try {
    window.localStorage.setItem(`em-storefront-cart:${slug}`, JSON.stringify({ savedAt: Date.now(), items }));
  } catch {
    /* private mode / blocked storage: cart simply lives in memory */
  }
}

export function clearStoredCart(slug: string): void {
  try {
    window.localStorage.removeItem(`em-storefront-cart:${slug}`);
  } catch {
    /* ignore */
  }
}

export function getOrCreateVisitorId(): string {
  try {
    const existing = window.localStorage.getItem("em-storefront-visitor");
    if (existing && existing.length <= 80) return existing;
    const fresh = (globalThis.crypto?.randomUUID?.() ?? `v-${Date.now()}-${Math.random().toString(36).slice(2)}`).slice(0, 80);
    window.localStorage.setItem("em-storefront-visitor", fresh);
    return fresh;
  } catch {
    return `v-${Date.now()}-${Math.random().toString(36).slice(2)}`.slice(0, 80);
  }
}

export function readCampaignRef(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const value = (params.get("c") || params.get("campaign") || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) ? value : undefined;
}

export function readHandoffCode(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const value = (params.get("ctx") || "").trim();
  return /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : undefined;
}

// Card-UX §3: ?p=<productId> deep link from a Messenger product card. The id
// is only ever used to locate an ALREADY-loaded, already-publicly-included
// product row on this page — an unknown or foreign id simply matches nothing,
// so it cannot leak or select data the storefront API has not exposed.
export function readProductDeepLink(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const value = (params.get("p") || "").trim();
  return /^[0-9a-fA-F][0-9a-fA-F-]{7,63}$/.test(value) ? value : undefined;
}

const BENGALI_DIGITS = "০১২৩৪৫৬৭৮৯";

/**
 * M12 D5 (SF-10): normalize a buyer-entered BD mobile to canonical 01XXXXXXXXX.
 * Mirrors the backend `extractMobile` authority: transliterate Bangla digits,
 * strip formatting separators and the +88/88 country code, prepend the leading
 * 0. Returns null when the result is not a valid BD mobile so callers keep the
 * raw input visible and show an honest validation message. Checkout always
 * submits the canonical form.
 */
export function normalizeBuyerPhone(input: string): string | null {
  if (typeof input !== "string") return null;
  let digits = input
    .trim()
    .replace(/[০-৯]/g, (d) => String(BENGALI_DIGITS.indexOf(d)))
    .replace(/[\s().-]/g, "")
    .replace(/^\+/, "");
  if (/^8801[3-9]\d{8}$/.test(digits)) digits = digits.slice(2);
  else if (/^88/.test(digits) && digits.length >= 12) digits = digits.slice(2);
  if (!digits.startsWith("0") && digits.length === 10) digits = `0${digits}`;
  return /^01[3-9]\d{8}$/.test(digits) ? digits : null;
}

/**
 * M12 D3c (SF-03 client leg): a pending-checkout marker survives a reload so a
 * buyer whose response was lost can recover the SAME committed order instead of
 * placing a duplicate. Only the idempotency key + slug are stored (no PII); the
 * server's checkout-status endpoint resolves the committed order by key.
 */
const PENDING_CHECKOUT_KEY = "em-storefront-pending-checkout";

export interface PendingCheckoutMarker {
  slug: string;
  key: string;
  savedAt: number;
}

export function savePendingCheckout(slug: string, key: string): void {
  try {
    window.localStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({ slug, key, savedAt: Date.now() }));
  } catch { /* blocked storage: recovery simply unavailable */ }
}

export function loadPendingCheckout(slug: string): PendingCheckoutMarker | null {
  try {
    const raw = window.localStorage.getItem(PENDING_CHECKOUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingCheckoutMarker;
    if (!parsed || parsed.slug !== slug || typeof parsed.key !== "string") return null;
    // A marker older than 24h is stale — the buyer has likely moved on.
    if (typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > 24 * 60 * 60 * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearPendingCheckout(): void {
  try {
    window.localStorage.removeItem(PENDING_CHECKOUT_KEY);
  } catch { /* ignore */ }
}

export interface HandoffSummaryInput {
  productName: string;
  optionLines: string[];
  quantity: number;
  priceLine?: string;
}

/**
 * Copy-paste Messenger handoff text (Journey A). Built from the ACTUAL cart
 * rows the server priced — never invented options; prices are shown as listed
 * and the summary itself tells the buyer the shop confirms the final amount.
 */
export function buildHandoffSummary(store: string, lines: HandoffSummaryInput[], bangla: boolean): string {
  if (bangla) {
    const body = lines.map((line) => [
      line.productName,
      ...line.optionLines,
      `পরিমাণ: ${line.quantity}`,
      ...(line.priceLine ? [line.priceLine] : []),
    ].join("\n")).join("\n\n");
    return `${store} — অর্ডার করতে চাই:\n\n${body}\n\n(ঠিকানা ও ফোন নম্বর চ্যাটে জানাবো)`;
  }
  const body = lines.map((line) => [
    line.productName,
    ...line.optionLines,
    `Quantity: ${line.quantity}`,
    ...(line.priceLine ? [line.priceLine] : []),
  ].join("\n")).join("\n\n");
  return `${store} — I would like to order:\n\n${body}\n\n(I will share address and phone in the chat)`;
}

/** Clipboard with the FB-in-app-browser reality: try the API, fall back to
 * a temporary textarea + execCommand, and report honestly on failure. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    // The browser itself enforces secure-context policy here: on insecure
    // origins writeText throws and the manual fallback below takes over.
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the manual path */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("aria-hidden", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export async function hashCheckoutPayload(payload: unknown): Promise<string> {
  const serialized = JSON.stringify(payload);
  const cryptoObject = globalThis.crypto;

  if (cryptoObject?.subtle && typeof TextEncoder !== "undefined") {
    try {
      const digest = await cryptoObject.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      // Fall back to the deterministic client-side fingerprint below.
    }
  }

  let first = 2166136261;
  let second = 2246822519;
  for (let index = 0; index < serialized.length; index += 1) {
    const code = serialized.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3266489917);
  }
  return `${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}
