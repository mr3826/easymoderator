import "@testing-library/jest-dom";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StorefrontReceiptPage from "./StorefrontReceiptPage";

const mocks = vi.hoisted(() => ({
  useParams: vi.fn(() => ({ slug: "market-one", token: "tok-1" })),
  getReceipt: vi.fn(),
}));

vi.mock("react-router-dom", () => ({ useParams: mocks.useParams }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { resolvedLanguage: "bn", language: "bn" } }),
}));
vi.mock("@/api/domains/storefront", () => ({ getStorefrontReceipt: mocks.getReceipt }));

const receipt = {
  order_number: "ORD-A1B2C3D4-000042",
  placed_at: "2026-12-03T10:00:00.000Z",
  order_status: "confirmed",
  payment_status: "unpaid",
  payment_method: "COD" as const,
  fulfillment_status: "unfulfilled",
  store_title: "Market One",
  items: [
    { name: "Cotton shirt", name_bn: "সুতি জামা", option_name: "রং", option_value: "লাল", quantity: 2, unit_price: 700, line_total: 1400 },
  ],
  subtotal: 1400,
  delivery_fee: 50,
  total: 1450,
  currency: "BDT",
  assistance: { available: true, mme_url: "https://m.me/1120001", page_name: "Market One" },
};

describe("StorefrontReceiptPage", () => {
  beforeEach(() => {
    mocks.useParams.mockReturnValue({ slug: "market-one", token: "tok-1" });
    mocks.getReceipt.mockReset().mockResolvedValue(receipt);
  });

  afterEach(() => cleanup());

  it("shows the server receipt, statuses and the messenger help path", async () => {
    render(<StorefrontReceiptPage />);

    expect(await screen.findByText("ORD-A1B2C3D4-000042")).toBeInTheDocument();
    expect(screen.getByText(/সুতি জামা/)).toBeInTheDocument();
    expect(screen.getByText("নিশ্চিত")).toBeInTheDocument();
    expect(screen.getByText(/বকেয়া/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "মেসেঞ্জারে দোকানকে জানান" })).toHaveAttribute("href", "https://m.me/1120001");
    expect(mocks.getReceipt).toHaveBeenCalledWith("tok-1");
  });

  it("degrades honestly when the token no longer resolves", async () => {
    mocks.getReceipt.mockRejectedValue({ statusCode: 404, code: "RECEIPT_NOT_FOUND" });
    render(<StorefrontReceiptPage />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("ORD-A1B2C3D4-000042")).not.toBeInTheDocument());
  });
});
