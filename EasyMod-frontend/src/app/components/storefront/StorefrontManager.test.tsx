import "@testing-library/jest-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
}));

vi.mock("@/api", () => ({ apiClient: { getProducts: mocks.getCatalog } }));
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
    });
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
});
