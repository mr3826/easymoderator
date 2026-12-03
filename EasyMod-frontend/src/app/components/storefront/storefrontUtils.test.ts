import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildHandoffSummary,
  clearStoredCart,
  copyTextToClipboard,
  getStorefrontErrorMessage,
  hashCheckoutPayload,
  loadStoredCart,
  localizedProductText,
  normalizePublicProductRows,
  productHasSoldOutVariants,
  readCampaignRef,
  readHandoffCode,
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
});
