import { describe, expect, it, vi } from "vitest";
import {
  buildHandoffSummary,
  clearPendingCheckout,
  clearStoredCart,
  copyTextToClipboard,
  formatStorefrontMoney,
  getStorefrontErrorMessage,
  getStorefrontErrorStatus,
  hashCheckoutPayload,
  isStorefrontPublished,
  loadPendingCheckout,
  loadStoredCart,
  localizedProductText,
  normalizeBuyerPhone,
  normalizePublicProductRows,
  productHasSoldOutVariants,
  readCampaignRef,
  readHandoffCode,
  savePendingCheckout,
  saveStoredCart,
} from "./storefrontUtils";

describe("storefront buyer helpers", () => {
  it.each([
    [{ statusCode: 404, message: "Not found" }, "unpublished or is no longer available"],
    [{ statusCode: 409, code: "STOCK_CHANGED", message: "Conflict" }, "Stock changed"],
    [{ statusCode: 409, code: "PRICE_CHANGED", message: "Conflict" }, "price changed"],
    [{ statusCode: 400, code: "INVALID_PRODUCT", message: "Invalid" }, "no longer available"],
    [{ statusCode: 400, message: "Bad request" }, "Bad request"],
    [{ statusCode: 429, message: "Rate limited" }, "Too many requests"],
  ])("provides a useful message for structured failures", (error, expected) => {
    expect(getStorefrontErrorMessage(error, "Fallback")).toContain(expected);
  });

  // P1-3: every mapped branch must have Bangla copy too — a bn render can
  // never fall back to the English system message.
  it.each([
    [{ statusCode: 429, message: "Rate limited" }, "অনেকগুলো অনুরোধ"],
    [{ code: "STOREFRONT_UNPUBLISHED" }, "আনপাবলিশ"],
    [{ statusCode: 409, code: "STOCK_CHANGED", message: "Conflict" }, "স্টক পরিবর্তন হয়েছে"],
    [{ statusCode: 409, code: "PRICE_CHANGED", message: "Conflict" }, "দাম পরিবর্তন"],
    [{ statusCode: 400, code: "INVALID_PRODUCT", message: "Invalid" }, "রিফ্রেশ"],
    [{ statusCode: 404, message: "Not found" }, "আর পাওয়া যাচ্ছে না"],
    [{ statusCode: 409, message: "Conflict" }, "কার্ট নিশ্চিত করা যায়নি"],
  ])("P1-3: localizes the system-error branches for Bangla", (error, expected) => {
    expect(getStorefrontErrorMessage(error, "Fallback", "bn")).toContain(expected);
  });

  it("P1-3: uses the localized badRequest copy only when the 400 carries no message", () => {
    expect(getStorefrontErrorMessage({ statusCode: 400 }, "", "bn")).toContain("হাইলাইট করা তথ্য");
    expect(getStorefrontErrorMessage({ statusCode: 400 }, "", "en")).toContain("highlighted details");
    expect(getStorefrontErrorMessage({ statusCode: 400, message: "Server detail" }, "", "bn")).toBe("Server detail");
  });

  it("P1-3: keeps the English behavior when no language is passed", () => {
    expect(getStorefrontErrorMessage({ statusCode: 429 }, "Fallback")).toContain("Too many requests");
    expect(getStorefrontErrorMessage({ statusCode: 429 }, "Fallback", "en")).toContain("Too many requests");
  });

  it("formats money with locale digits, the same way the buyer surface does", () => {
    expect(formatStorefrontMoney(1450, "bn")).toContain("১,৪৫০");
    expect(formatStorefrontMoney(1450, "en")).toContain("1,450");
  });

  it.each([
    [{ status: 404 }, 404],
    [{ statusCode: 503 }, 503],
    [{ response: { status: 429 } }, 429],
    [{ response: { statusCode: 409 } }, 409],
  ])("reads recovery status from common client error shapes", (error, expected) => {
    expect(getStorefrontErrorStatus(error)).toBe(expected);
  });

  it("normalizes product and variant rows and chooses the requested language", () => {
    const products = normalizePublicProductRows([
      {
        id: "p-1",
        name: "Cotton shirt",
        name_bn: "সুতি জামা",
        description: "Soft cotton",
        description_bn: "নরম সুতি কাপড়",
        price: 500,
      },
      {
        id: "v-1",
        product_id: "p-1",
        name: "Cotton shirt",
        option_name: "Size",
        option_value: "M",
        price: 550,
      },
    ]);

    expect(products).toHaveLength(1);
    expect(products[0].variants).toEqual([
      { id: "v-1", option_name: "Size", option_value: "M", price: 550, available: null },
    ]);
    // Unknown stock must stay unknown, never silently "in stock".
    expect(products[0].available).toBeNull();
    expect(productHasSoldOutVariants(products[0])).toBe(false);
    expect(localizedProductText(products[0], "en")).toEqual({ name: "Cotton shirt", description: "Soft cotton" });
    expect(localizedProductText(products[0], "bn")).toEqual({ name: "সুতি জামা", description: "নরম সুতি কাপড়" });
  });

  it("hashes identical checkout payloads consistently and changes the hash with buyer data", async () => {
    const original = { customer_name: "A", items: [{ product_id: "p-1", quantity: 1 }] };
    expect(await hashCheckoutPayload(original)).toBe(await hashCheckoutPayload(original));
    expect(await hashCheckoutPayload(original)).not.toBe(
      await hashCheckoutPayload({ ...original, customer_name: "B" }),
    );
  });

  it("builds the Messenger handoff summary from real selection rows only", () => {
    const text = buildHandoffSummary("Market One", [{
      productName: "Polo T-shirt",
      optionLines: ["Color: Black", "Size: L"],
      quantity: 2,
      priceLine: "Price: ৳1,400",
    }], false);
    expect(text).toContain("Polo T-shirt");
    expect(text).toContain("Color: Black");
    expect(text).toContain("Size: L");
    expect(text).toContain("Quantity: 2");
    const bn = buildHandoffSummary("মার্কেট", [{ productName: "জামা", optionLines: [], quantity: 1 }], true);
    expect(bn).toContain("পরিমাণ: 1");
    expect(bn).toContain("মার্কেট");
  });

  it("persists and expires the per-store cart", () => {
    const items = [{ productId: "p-1", variantId: "v-1", quantity: 2 }];
    saveStoredCart("shop-a", items);
    expect(loadStoredCart("shop-a")).toEqual(items);
    expect(loadStoredCart("shop-b")).toEqual([]);

    window.localStorage.setItem("em-storefront-cart:old", JSON.stringify({ savedAt: Date.now() - 8 * 24 * 3600 * 1000, items }));
    expect(loadStoredCart("old")).toEqual([]);

    window.localStorage.setItem("em-storefront-cart:broken", "{not json");
    expect(loadStoredCart("broken")).toEqual([]);
    clearStoredCart("shop-a");
    expect(loadStoredCart("shop-a")).toEqual([]);
  });

  it("accepts only link-safe campaign refs and shaped handoff codes", () => {
    expect(readCampaignRef("c=night-1203")).toBe("night-1203");
    expect(readCampaignRef("campaign=live.one_x")).toBe("live.one_x");
    expect(readCampaignRef("c=unsafe/../../x")).toBeUndefined();
    expect(readCampaignRef("")).toBeUndefined();
    expect(readHandoffCode("ctx=Abc123_-def4567890")).toBe("Abc123_-def4567890");
    expect(readHandoffCode("ctx=short")).toBeUndefined();
  });

  it("falls back to manual copy when the clipboard API is unavailable", async () => {
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: undefined });
    const exec = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    await expect(copyTextToClipboard("hello")).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("reports failure honestly when even the fallback throws", async () => {
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: undefined });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: () => { throw new Error("blocked"); },
    });
    await expect(copyTextToClipboard("hello")).resolves.toBe(false);
  });

  it("M12 SF-10: normalizes BD mobile formats to canonical and rejects invalid input", () => {
    expect(normalizeBuyerPhone("01712345678")).toBe("01712345678");
    expect(normalizeBuyerPhone("+8801712345678")).toBe("01712345678");
    expect(normalizeBuyerPhone("8801712345678")).toBe("01712345678");
    expect(normalizeBuyerPhone("০১৭১২৩৪৫৬৭৮")).toBe("01712345678");
    expect(normalizeBuyerPhone("01712-345678")).toBe("01712345678");
    expect(normalizeBuyerPhone("1712345678")).toBe("01712345678");
    expect(normalizeBuyerPhone("12345")).toBeNull();
    expect(normalizeBuyerPhone("01212345678")).toBeNull();
    expect(normalizeBuyerPhone("")).toBeNull();
  });

  it("M12 SF-03: pending-checkout marker is slug-scoped, recoverable, and clearable", () => {
    savePendingCheckout("shop-a", "checkout-key-1");
    expect(loadPendingCheckout("shop-a")).toEqual(expect.objectContaining({ slug: "shop-a", key: "checkout-key-1" }));
    expect(loadPendingCheckout("shop-b")).toBeNull();
    clearPendingCheckout();
    expect(loadPendingCheckout("shop-a")).toBeNull();

    window.localStorage.setItem("em-storefront-pending-checkout", JSON.stringify({ slug: "shop-a", key: "k", savedAt: Date.now() - 25 * 3600 * 1000 }));
    expect(loadPendingCheckout("shop-a")).toBeNull();
  });

  // M12 review F13: identical corpus to the backend phone.validator contract
  // test. Keep in sync — a one-sided tolerance change must fail one of these.
  it("M12 F13: phone normalization matches the backend contract corpus", () => {
    const corpus: Array<[string, string | null]> = [
      ["01712345678", "01712345678"],
      ["+8801712345678", "01712345678"],
      ["8801712345678", "01712345678"],
      ["০১৭১২৩৪৫৬৭৮", "01712345678"],
      ["+৮৮০১৭১২৩৪৫৬৭৮", "01712345678"],
      ["৮৮০১৭১২৩৪৫৬৭৮", "01712345678"],
      ["01712-345678", "01712345678"],
      ["01712 345678", "01712345678"],
      ["+88 (01712) 345-678", "01712345678"],
      ["1712345678", "01712345678"],
      [" 01712345678 ", "01712345678"],
      ["0171234567", null],
      ["12345", null],
      ["01212345678", null],
      ["০১২১২৩৪৫৬৭৮", null],
      ["", null],
    ];
    for (const [input, expected] of corpus) {
      expect(normalizeBuyerPhone(input)).toBe(expected);
    }
  });
});

// Task 7 review (folded minor): ONE published-truth chain for hub card and
// manager; this is it. Any persisted signal counts; absence is never published.
describe("isStorefrontPublished", () => {
  it.each([
    ["is_published", { is_published: true }],
    ["published", { published: true }],
    ["published_at", { published_at: "2026-12-01T00:00:00Z" }],
    ["status", { status: "published" }],
  ] as const)("treats the persisted %s signal as published", (_source, fields) => {
    expect(isStorefrontPublished({ slug: "night-live", title: "Night Live", ...fields })).toBe(true);
  });

  it("never treats null/absent/draft records as published", () => {
    expect(isStorefrontPublished(null)).toBe(false);
    expect(isStorefrontPublished(undefined)).toBe(false);
    expect(isStorefrontPublished({ slug: "night-live", title: "Night Live" })).toBe(false);
    expect(isStorefrontPublished({ slug: "night-live", title: "Night Live", is_published: false })).toBe(false);
    expect(isStorefrontPublished({ slug: "night-live", title: "Night Live", status: "draft" })).toBe(false);
    expect(isStorefrontPublished({ slug: "night-live", title: "Night Live", published_at: null })).toBe(false);
  });

  it("keeps is_published:false authoritative over a stale published_at (chain order pin)", () => {
    expect(isStorefrontPublished({
      slug: "night-live", title: "Night Live", is_published: false, published_at: "2026-12-01T00:00:00Z",
    })).toBe(false);
  });
});
