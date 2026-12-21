import "@testing-library/jest-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StorefrontManager from "./StorefrontManager";

const mocks = vi.hoisted(() => ({
  getCatalog: vi.fn(),
  getManage: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  updateSettings: vi.fn(),
  updateProducts: vi.fn(),
  publish: vi.fn(),
  unpublish: vi.fn(),
  messagingHandoff: vi.fn(),
  getStats: vi.fn(),
  invalidateQueries: vi.fn(),
  getCurrentShop: vi.fn(),
}));

// Task 7: every manager mutation must invalidate the hub card's query key
// ["storefront-manage", shopId] so the card is fresh on return-to-hub. The
// manager reaches the shared client singleton directly (it is not a
// react-query consumer itself), so the lane pins the singleton boundary.
vi.mock("@/app/lib/queryClient", () => ({ queryClient: { invalidateQueries: mocks.invalidateQueries } }));
vi.mock("@/app/lib/auth", () => ({ authService: { getCurrentShop: mocks.getCurrentShop } }));
// Real locale files (not the key-passthrough t mock) for the copy pins below.
import enLocale from "@/i18n/locales/en.json";
import bnLocale from "@/i18n/locales/bn.json";

vi.mock("@/api", () => ({ apiClient: { getProducts: mocks.getCatalog } }));
vi.mock("@/api/domains/product", () => ({ uploadProductImage: vi.fn().mockResolvedValue("https://cdn.example/logo.png") }));
vi.mock("@/app/lib/downscaleImage", () => ({ downscaleImage: vi.fn().mockResolvedValue("data:image/png;base64,x") }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/api/domains/storefront", () => ({
  getStorefrontManage: mocks.getManage,
  createStorefront: mocks.create,
  updateStorefront: mocks.update,
  updateStorefrontSettings: mocks.updateSettings,
  updateStorefrontProducts: mocks.updateProducts,
  publishStorefront: mocks.publish,
  unpublishStorefront: mocks.unpublish,
  getStorefrontMessagingHandoff: mocks.messagingHandoff,
  getStorefrontStats: mocks.getStats,
}));

const existingStore = {
  id: "store-1",
  slug: "market-one",
  title: "Market One",
  description: "Local goods",
  logo_url: null,
  settings: { delivery_fee: 55, delivery_note: "Call first" },
  selected_products: [],
  is_published: false,
};

describe("StorefrontManager", () => {
  beforeEach(() => {
    mocks.getCatalog.mockReset().mockResolvedValue([
      {
        id: "p-1", name: "Cotton shirt", price: 500, status: "active", is_active: true,
        product_variants: [{ id: "v-1", option_name: "Size", option_value: "M", price: 500 }],
      },
      { id: "p-2", name: "Inactive shirt", price: 200, status: "inactive", is_active: false },
    ]);
    mocks.getManage.mockReset().mockResolvedValue(existingStore);
    mocks.create.mockReset().mockResolvedValue(undefined);
    mocks.update.mockReset().mockResolvedValue(undefined);
    mocks.updateSettings.mockReset().mockResolvedValue(undefined);
    mocks.updateProducts.mockReset().mockResolvedValue(undefined);
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.unpublish.mockReset().mockResolvedValue(undefined);
    mocks.messagingHandoff.mockReset().mockResolvedValue({ available: true, mme_url: "https://m.me/1120001" });
    mocks.getStats.mockReset().mockResolvedValue({
      days: 7, since: "2026-11-26T00:00:00.000Z", visits: 41, add_to_carts: 9,
      handoff_copies: 4, orders: 6, unique_customers: 5, delivered_orders: 2,
      delivered_revenue_bdt: 2900, campaign_refs: ["night-1203"],
      campaigns: [{ campaign_ref: "night-1203", orders: 3, delivered_orders: 2, delivered_revenue_bdt: 1450 }],
    });
    mocks.invalidateQueries.mockReset();
    mocks.getCurrentShop.mockReset().mockReturnValue({ id: "shop-1", role: "owner" });
  });

  afterEach(() => cleanup());

  it("loads active catalog products and persists selected variant IDs", async () => {
    render(<StorefrontManager />);

    expect(await screen.findByText("Cotton shirt")).toBeInTheDocument();
    expect(screen.queryByText("Inactive shirt")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Size: M"));
    fireEvent.click(screen.getByRole("button", { name: "storefrontPage.products.save" }));

    await waitFor(() => {
      expect(mocks.updateProducts).toHaveBeenCalledWith({
        selected_products: [{ product_id: "p-1", variant_ids: ["v-1"] }],
      });
    });
    expect(mocks.getCatalog).toHaveBeenCalledTimes(1);
  });

  it("shows the shopping link with the store slug and copies it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });

    const origin = window.location.origin;
    render(<StorefrontManager />);
    expect(await screen.findByText("storefrontPage.title")).toBeInTheDocument();
    expect(screen.getAllByText(`${origin}/store/market-one`).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "storefrontPage.link.copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${origin}/store/market-one`));
    // The label flip happens when copyTextToClipboard's promise chain settles —
    // a microtask AFTER writeText() is observed above. A synchronous getByText
    // raced that flush (three CI lanes failed on it 2026-12-09 under load);
    // findByText polls with act() flushing. The 4s copied-state timer leaves
    // ample window.
    expect(await screen.findByText("storefrontPage.link.copied")).toBeInTheDocument();
    expect(screen.getByTestId("storefront-stats-row")).toBeInTheDocument();
  });

  it("appends a campaign reference to the shared link", async () => {
    const origin = window.location.origin;
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");
    fireEvent.change(screen.getByLabelText("storefrontPage.link.campaignLabel"), { target: { value: "night-1203" } });

    expect(screen.getByText(`${origin}/store/market-one?c=night-1203`)).toBeInTheDocument();
  });

  it("shows the backend gate state without loading catalog data", async () => {
    mocks.getManage.mockRejectedValueOnce({
      statusCode: 403,
      code: "STOREFRONT_ADDON_DISABLED",
      message: "This shop has not enabled the storefront add-on.",
      details: { enabled: false },
    });

    render(<StorefrontManager />);

    expect(await screen.findByRole("heading", { name: "storefrontPage.blocked.title" })).toBeInTheDocument();
    expect(screen.getByText("This shop has not enabled the storefront add-on.")).toBeInTheDocument();
    expect(mocks.getCatalog).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("creates a new store with only supported non-empty optional fields", async () => {
    mocks.getManage.mockResolvedValue(null);
    render(<StorefrontManager />);

    const title = await screen.findByLabelText(/storefrontPage\.profile\.name/);
    fireEvent.change(title, { target: { value: "  Fresh Market  " } });
    fireEvent.change(screen.getByLabelText(/storefrontPage\.profile\.slug/), { target: { value: "fresh-market" } });
    fireEvent.submit(title.closest("form")!);

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({ title: "Fresh Market", slug: "fresh-market" });
    });
  });

  it("saves null flat fee to restore merchant zone pricing", async () => {
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    // existingStore has a flat fee of 55; switching to auto must store null.
    fireEvent.click(screen.getByRole("radio", { name: /storefrontPage\.delivery\.modeAuto\b/ }));

    const settingsForm = screen.getByText("storefrontPage.delivery.save").closest("form")!;
    fireEvent.submit(settingsForm);

    await waitFor(() => {
      expect(mocks.updateSettings).toHaveBeenCalledWith({ delivery_fee: null, delivery_note: "Call first" });
    });
  });

  it("M12 SF-08: copy/share use the PERSISTED slug, never the editable form state", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    const origin = window.location.origin;
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    // Merchant half-types a new slug but has NOT saved it.
    fireEvent.change(screen.getByLabelText(/storefrontPage\.profile\.slug/), { target: { value: "half-typed-slug" } });
    fireEvent.click(screen.getByRole("button", { name: "storefrontPage.link.copy" }));

    // The shared link must still be the persisted slug, not the draft.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${origin}/store/market-one`));
    expect(writeText).not.toHaveBeenCalledWith(`${origin}/store/half-typed-slug`);
  });

  it("M12 D6: changing the slug while published requires explicit confirmation", async () => {
    mocks.getManage.mockResolvedValue({ ...existingStore, is_published: true });
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    fireEvent.change(screen.getByLabelText(/storefrontPage\.profile\.slug/), { target: { value: "new-slug" } });
    const profileForm = screen.getByLabelText(/storefrontPage\.profile\.name/).closest("form")!;
    fireEvent.submit(profileForm);

    // The confirmation dialog appears; nothing is persisted yet.
    expect(await screen.findByText("storefrontPage.profile.slugConfirmTitle")).toBeInTheDocument();
    expect(mocks.update).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "storefrontPage.profile.slugConfirmAction" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
  });

  it("announces section-level unsaved state and restores focus after closing the buyer-like preview with Escape", async () => {
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");
    // The header title renders while loading too; wait for the loaded section
    // before the sync pill assertions, or the query races the async hydration
    // on contended machines.
    await screen.findByLabelText(/storefrontPage\.profile\.name/);

    expect(screen.getByRole("status", { name: "storefrontPage.profile.title: Saved" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/storefrontPage\.profile\.name/), { target: { value: "Changed Market" } });
    expect(screen.getByRole("status", { name: "storefrontPage.profile.title: Unsaved changes" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Cotton shirt/ }));

    const previewButton = screen.getByRole("button", { name: "storefrontPage.preview.open" });
    previewButton.focus();
    fireEvent.click(previewButton);
    const preview = await screen.findByRole("dialog", { name: "Changed Market" });
    expect(preview).toBeInTheDocument();
    expect(within(preview).getByText("Cotton shirt")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(previewButton);
  });

  // P1-1 regression: the snapshot used to be a ref, so the sectionDirty memo
  // never recomputed after a successful save and the pills stayed "Unsaved
  // changes". Every save handler path must settle its pill back to Saved.
  it("P1-1: the profile pill returns to Saved after a successful save", async () => {
    mocks.getManage
      .mockReset()
      .mockResolvedValueOnce(existingStore)
      .mockResolvedValueOnce({ ...existingStore, title: "Renamed Market" });
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    const titleInput = screen.getByLabelText(/storefrontPage\.profile\.name/);
    fireEvent.change(titleInput, { target: { value: "Renamed Market" } });
    expect(screen.getByRole("status", { name: "storefrontPage.profile.title: Unsaved changes" })).toBeInTheDocument();

    fireEvent.submit(titleInput.closest("form")!);
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    expect(await screen.findByRole("status", { name: "storefrontPage.profile.title: Saved" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "storefrontPage.profile.title: Unsaved changes" })).toBeNull();
  });

  it("P1-1: the delivery pill returns to Saved after a successful save", async () => {
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    // existingStore has a flat fee of 55; switching to auto makes the section dirty.
    fireEvent.click(screen.getByRole("radio", { name: /storefrontPage\.delivery\.modeAuto\b/ }));
    expect(screen.getByRole("status", { name: "storefrontPage.delivery.title: Unsaved changes" })).toBeInTheDocument();

    fireEvent.submit(screen.getByText("storefrontPage.delivery.save").closest("form")!);
    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalled());
    expect(await screen.findByRole("status", { name: "storefrontPage.delivery.title: Saved" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "storefrontPage.delivery.title: Unsaved changes" })).toBeNull();
  });

  it("P1-1: the products pill returns to Saved after a successful save", async () => {
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    fireEvent.click(screen.getByRole("checkbox", { name: /Cotton shirt/ }));
    expect(screen.getByRole("status", { name: "storefrontPage.products.title: Unsaved changes" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "storefrontPage.products.save" }));
    await waitFor(() => expect(mocks.updateProducts).toHaveBeenCalled());
    expect(await screen.findByRole("status", { name: "storefrontPage.products.title: Saved" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "storefrontPage.products.title: Unsaved changes" })).toBeNull();
  });
});

// Task 7 (S09): hub-card freshness contract + honest copy.
describe("StorefrontManager hub-card invalidation (Task 7)", () => {
  // NOTE: this describe is a sibling of the main suite, so it needs its own
  // mock setup — without it the api mocks fall back to resolving undefined.
  beforeEach(() => {
    mocks.getCatalog.mockReset().mockResolvedValue([
      {
        id: "p-1", name: "Cotton shirt", price: 500, status: "active", is_active: true,
        product_variants: [{ id: "v-1", option_name: "Size", option_value: "M", price: 500 }],
      },
    ]);
    mocks.getManage.mockReset().mockResolvedValue(existingStore);
    mocks.create.mockReset().mockResolvedValue(undefined);
    mocks.update.mockReset().mockResolvedValue(undefined);
    mocks.updateSettings.mockReset().mockResolvedValue(undefined);
    mocks.updateProducts.mockReset().mockResolvedValue(undefined);
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.unpublish.mockReset().mockResolvedValue(undefined);
    mocks.messagingHandoff.mockReset().mockResolvedValue({ available: true, mme_url: "https://m.me/1" });
    mocks.getStats.mockReset().mockResolvedValue({ days: 7, since: "2026-11-26T00:00:00.000Z", visits: 0, add_to_carts: 0, handoff_copies: 0, orders: 0, unique_customers: 0, delivered_orders: 0, delivered_revenue_bdt: 0, campaign_refs: [] });
    mocks.invalidateQueries.mockReset();
    mocks.getCurrentShop.mockReset().mockReturnValue({ id: "shop-1", role: "owner" });
  });
  afterEach(() => cleanup());

  it("invalidates the hub card query key after a profile update", async () => {
    render(<StorefrontManager />);
    await screen.findByText("storefrontPage.title");

    const titleInput = screen.getByLabelText(/storefrontPage\.profile\.name/);
    fireEvent.change(titleInput, { target: { value: "Renamed Market" } });
    fireEvent.submit(titleInput.closest("form")!);
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());

    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["storefront-manage", "shop-1"] });
  });

  it("invalidates the hub card after a create on a shop with no store yet", async () => {
    mocks.getManage.mockResolvedValue(null);
    render(<StorefrontManager />);

    const titleInput = await screen.findByLabelText(/storefrontPage\.profile\.name/);
    fireEvent.change(titleInput, { target: { value: "Fresh Market" } });
    fireEvent.submit(titleInput.closest("form")!);
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());

    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["storefront-manage", "shop-1"] });
  });

  it("invalidates the hub card after settings and product saves", async () => {
    render(<StorefrontManager />);
    await screen.findByLabelText(/storefrontPage\.profile\.name/);

    fireEvent.click(screen.getByRole("radio", { name: /storefrontPage\.delivery\.modeAuto\b/ }));
    fireEvent.submit(screen.getByText("storefrontPage.delivery.save").closest("form")!);
    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalled());
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["storefront-manage", "shop-1"] });

    mocks.invalidateQueries.mockClear();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Cotton shirt/ }));
    fireEvent.click(screen.getByRole("button", { name: "storefrontPage.products.save" }));
    await waitFor(() => expect(mocks.updateProducts).toHaveBeenCalled());
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["storefront-manage", "shop-1"] });
  });

  it.each([
    ["publish", "storefrontPage.publish.publish", "publish" as const],
    ["unpublish", "storefrontPage.publish.unpublish", "unpublish" as const],
  ])("invalidates the hub card after %s", async (_label, buttonKey, mockName) => {
    if (mockName === "unpublish") mocks.getManage.mockResolvedValue({ ...existingStore, is_published: true });
    render(<StorefrontManager />);
    await screen.findByLabelText(/storefrontPage\.profile\.name/);

    fireEvent.click(await screen.findByRole("button", { name: buttonKey }));
    await waitFor(() => expect(mocks[mockName]).toHaveBeenCalled());
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["storefront-manage", "shop-1"] });
  });
});

// Task 7: locale copy pins — the manager lane renders through a key-passthrough
// t(), so the honest wording itself is pinned against the locale files.
describe("storefront locale copy (Task 7)", () => {
  it('renames the readiness link row to "Public link available" without implying a probe', () => {
    expect(enLocale.storefrontPage.readiness.link).toBe("Public link available");
    expect(bnLocale.storefrontPage.readiness.link).toBe("পাবলিক লিংক আছে");
    expect(enLocale.storefrontPage.readiness.link).not.toMatch(/works/i);
  });

  it("describes the selection count as references, not stock or buyability", () => {
    expect(enLocale.storefrontPage.products.selectedCount.toLowerCase()).toContain("reference");
    expect(enLocale.storefrontPage.products.selectedCount).not.toMatch(/stock|available|buyable/i);
    expect(bnLocale.storefrontPage.products.selectedCount).toContain("রেফারেন্স");
  });

  it("ships every hub storefrontSetup key in EN and BN with the mission-bound copy", () => {
    expect(enLocale.manageShop.hub.storefrontSetup.name).toBe("Storefront setup");
    expect(bnLocale.manageShop.hub.storefrontSetup.name).toBe("স্টোরফ্রন্ট সেটআপ");
    expect(enLocale.manageShop.hub.storefrontSetup.action.setUp).toBe("Set up storefront");
    expect(bnLocale.manageShop.hub.storefrontSetup.action.setUp).toBe("স্টোরফ্রন্ট তৈরি করুন");
    expect(enLocale.manageShop.hub.storefrontSetup.action.continue).toBe("Continue setup");
    expect(bnLocale.manageShop.hub.storefrontSetup.action.continue).toBe("সেটআপ চালিয়ে যান");
    expect(enLocale.manageShop.hub.storefrontSetup.action.manage).toBe("Manage");
    expect(bnLocale.manageShop.hub.storefrontSetup.action.manage).toBe("পরিচালনা করুন");
    expect(enLocale.manageShop.hub.storefrontSetup.action.view).toBe("View store");
    expect(bnLocale.manageShop.hub.storefrontSetup.action.view).toBe("স্টোরফ্রন্ট দেখুন");
    expect(enLocale.manageShop.hub.storefrontSetup.status.error).toBe("Storefront status unavailable");
    expect(bnLocale.manageShop.hub.storefrontSetup.status.error).toBe("স্টোরফ্রন্টের অবস্থা পাওয়া যায়নি");
    expect(enLocale.manageShop.hub.storefrontSetup.status.retry).toBe("Retry");
    expect(bnLocale.manageShop.hub.storefrontSetup.status.retry).toBe("আবার চেষ্টা করুন");
  });
});
