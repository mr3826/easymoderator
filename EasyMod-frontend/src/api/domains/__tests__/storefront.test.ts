import { beforeEach, describe, expect, it, vi } from "vitest";

const { get, post, patch, put, skipShopIdConfig } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  put: vi.fn(),
  skipShopIdConfig: vi.fn((config: Record<string, unknown> = {}) => ({ ...config, __skipShopId: true })),
}));

vi.mock("@/shared/lib/http/client", () => ({ httpClient: { get, post, patch, put, skipShopIdConfig } }));

describe("storefront API domain", () => {
  beforeEach(() => vi.clearAllMocks());

  it("uses the management paths and unwraps a missing storefront", async () => {
    const storefront = await import("../storefront");
    get.mockResolvedValueOnce({ data: { success: true, data: null } });

    await expect(storefront.getStorefrontManage()).resolves.toBeNull();
    expect(get).toHaveBeenCalledWith("/api/storefront/manage");

    const createPayload = { title: "Market", slug: "market" };
    await storefront.createStorefront(createPayload);
    expect(post).toHaveBeenCalledWith("/api/storefront/manage", createPayload);

    const patchPayload = { title: "Market Updated" };
    await storefront.updateStorefront(patchPayload);
    expect(patch).toHaveBeenCalledWith("/api/storefront/manage", patchPayload);

    const settings = { delivery_fee: 60, delivery_note: "Call on arrival" };
    await storefront.updateStorefrontSettings(settings);
    expect(put).toHaveBeenCalledWith("/api/storefront/manage/settings", settings);

    const selection = { selected_products: [{ product_id: "p-1", variant_ids: ["v-1"] }] };
    await storefront.updateStorefrontProducts(selection);
    expect(put).toHaveBeenCalledWith("/api/storefront/manage/products", selection);

    await storefront.publishStorefront();
    expect(post).toHaveBeenCalledWith("/api/storefront/manage/publish");
    await storefront.unpublishStorefront();
    expect(post).toHaveBeenCalledWith("/api/storefront/manage/unpublish");
  });

  // Task 7 (S08/S11): the manage boundary must not flatten a FAILED envelope
  // into false absence. The generic unwrap returns `.data` whenever the key
  // exists, so a 200 `{success:false,data:null}` used to resolve to null —
  // identical to a real "no store yet". Hub/manager honesty requires the two
  // to be distinguishable AT THIS BOUNDARY while keeping the raw-shape
  // compatibility the existing lane pins above.
  describe("getStorefrontManage envelope boundary", () => {
    it("throws when the envelope reports failure even though data is null", async () => {
      const storefront = await import("../storefront");
      get.mockResolvedValueOnce({ data: { success: false, data: null } });
      await expect(storefront.getStorefrontManage()).rejects.toBeTruthy();
    });

    it("maps a successful empty envelope to null — independently of the failure case", async () => {
      const storefront = await import("../storefront");
      get.mockResolvedValueOnce({ data: { success: true, data: null } });
      await expect(storefront.getStorefrontManage()).resolves.toBeNull();
    });

    it("throws when a failed envelope still carries a record body", async () => {
      const storefront = await import("../storefront");
      get.mockResolvedValueOnce({ data: { success: false, data: { slug: "half-truth", title: "Half Truth" } } });
      await expect(storefront.getStorefrontManage()).rejects.toBeTruthy();
    });

    it("surfaces the envelope error code and message on the thrown error", async () => {
      const storefront = await import("../storefront");
      get.mockResolvedValueOnce({
        data: { success: false, data: null, error: { code: "STOREFRONT_GATE_ERROR", message: "Gate check failed" } },
      });
      const caught = await storefront.getStorefrontManage().catch((error: unknown) => error);
      expect((caught as { code?: string }).code).toBe("STOREFRONT_GATE_ERROR");
      expect((caught as Error).message).toBe("Gate check failed");
    });

    it("throws on a malformed envelope: success without a data property, or a non-object record", async () => {
      const storefront = await import("../storefront");
      get.mockResolvedValueOnce({ data: { success: true } });
      await expect(storefront.getStorefrontManage()).rejects.toBeTruthy();

      get.mockResolvedValueOnce({ data: { data: "unexpected-string" } });
      await expect(storefront.getStorefrontManage()).rejects.toBeTruthy();
    });

    it("keeps raw-shape compatibility: an un-enveloped record and a success:true record both pass through", async () => {
      const storefront = await import("../storefront");
      const record = { slug: "market-one", title: "Market One", is_published: false };
      get.mockResolvedValueOnce({ data: record });
      await expect(storefront.getStorefrontManage()).resolves.toEqual(record);

      get.mockResolvedValueOnce({ data: { success: true, data: record } });
      await expect(storefront.getStorefrontManage()).resolves.toEqual(record);
    });
  });

  it("uses public storefront paths and sends only the checkout contract plus idempotency header", async () => {
    const storefront = await import("../storefront");
    const details = {
      slug: "blue-market",
      title: "Blue Market",
      description: null,
      logo_url: null,
      settings: { delivery_fee: 40, delivery_note: "" },
    };
    const rows = [{ id: "p-1", name: "Shirt", price: 500 }];
    get
      .mockResolvedValueOnce({ data: { success: true, data: details } })
      .mockResolvedValueOnce({ data: { success: true, data: rows } });
    await expect(storefront.getPublicStorefront("blue market")).resolves.toEqual(details);
    await expect(storefront.getPublicStorefrontProducts("blue market")).resolves.toEqual(rows);
    expect(get).toHaveBeenNthCalledWith(1, "/api/storefront/public/blue%20market", { __skipGlobalErrorToast: true, __skipShopId: true });
    expect(get).toHaveBeenNthCalledWith(2, "/api/storefront/public/blue%20market/products", { __skipGlobalErrorToast: true, __skipShopId: true });

    const payload = {
      customer_name: "A Buyer",
      customer_phone: "01700000000",
      delivery_address: { district: "Dhaka", area: "Mirpur", street_address: "Road 1" },
      consent: true as const,
      items: [{ product_id: "p-1", quantity: 2 }],
    };
    const result = {
      order_number: "SM-1001",
      total: 1040,
      payment_status: "unpaid" as const,
      order_status: "confirmed" as const,
    };
    post.mockResolvedValueOnce({ data: { success: true, data: result } });

    await expect(storefront.createStorefrontCheckout("blue-market", payload, "key-1")).resolves.toEqual(result);
    expect(post).toHaveBeenCalledWith(
      "/api/storefront/public/blue-market/checkout",
      payload,
      { headers: { "Idempotency-Key": "key-1" }, __skipGlobalErrorToast: true, __skipShopId: true },
    );
  });

  it("uses the Commerce OS quote, receipt, handoff and events paths", async () => {
    const storefront = await import("../storefront");

    get.mockResolvedValueOnce({ data: { success: true, data: { order_number: "ORD-1" } } });
    await expect(storefront.getStorefrontReceipt("tok en/../x")).resolves.toEqual({ order_number: "ORD-1" });
    expect(get).toHaveBeenLastCalledWith("/api/storefront/public/receipt/tok%20en%2F..%2Fx", { __skipGlobalErrorToast: true, __skipShopId: true });

    get.mockResolvedValueOnce({ data: { success: true, data: { available: true, mme_url: "https://m.me/1" } } });
    await storefront.getStorefrontMessagingHandoff("blue-market");
    expect(get).toHaveBeenLastCalledWith("/api/storefront/public/blue-market/handoff", { __skipGlobalErrorToast: true, __skipShopId: true });

    get.mockResolvedValueOnce({ data: { success: true, data: { restored: true } } });
    await storefront.resolveStorefrontHandoffContext("blue-market", "ctx-code");
    expect(get).toHaveBeenLastCalledWith("/api/storefront/public/blue-market/handoff/ctx-code", { __skipGlobalErrorToast: true, __skipShopId: true });

    post.mockResolvedValueOnce({ data: { success: true, data: { items: [], subtotal: 0, delivery_fee: 0, total: 0 } } });
    await storefront.createStorefrontQuote("blue-market", { items: [{ product_id: "p-1", quantity: 1 }] });
    expect(post).toHaveBeenLastCalledWith(
      "/api/storefront/public/blue-market/quote",
      { items: [{ product_id: "p-1", quantity: 1 }] },
      { __skipGlobalErrorToast: true, __skipShopId: true },
    );

    post.mockResolvedValueOnce({ data: { success: true } });
    await storefront.recordStorefrontJourneyEvents("blue-market", {
      session_id: "s-1",
      events: [{ name: "storefront_view" }],
    });
    expect(post).toHaveBeenLastCalledWith(
      "/api/storefront/public/blue-market/events",
      { session_id: "s-1", events: [{ name: "storefront_view" }] },
      { __skipGlobalErrorToast: true, __skipShopId: true },
    );

    post.mockResolvedValueOnce({ data: { success: true, data: { code: "abc", expires_at: "x" } } });
    await storefront.createStorefrontHandoffRef("conv-1");
    expect(post).toHaveBeenLastCalledWith("/api/storefront/manage/handoff-refs", { conversation_id: "conv-1" });
  });
});
