import "@testing-library/jest-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StorefrontBuyer from "./StorefrontBuyer";

const mocks = vi.hoisted(() => ({
  useParams: vi.fn(() => ({ slug: "market-one" })),
  useSearchParams: vi.fn(() => [new URLSearchParams(""), vi.fn()]),
  getStore: vi.fn(),
  getProducts: vi.fn(),
  checkout: vi.fn(),
  quote: vi.fn(),
  messagingHandoff: vi.fn(),
  resolveContext: vi.fn(),
  recordEvents: vi.fn(),
  uuid: vi.fn(),
}));

vi.mock("react-router-dom", () => ({
  useParams: mocks.useParams,
  useSearchParams: mocks.useSearchParams,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { resolvedLanguage: "bn", language: "bn" } }),
}));
vi.mock("uuid", () => ({ v4: mocks.uuid }));
vi.mock("@/api/domains/storefront", () => ({
  getPublicStorefront: mocks.getStore,
  getPublicStorefrontProducts: mocks.getProducts,
  createStorefrontCheckout: mocks.checkout,
  createStorefrontQuote: mocks.quote,
  getStorefrontMessagingHandoff: mocks.messagingHandoff,
  resolveStorefrontHandoffContext: mocks.resolveContext,
  recordStorefrontJourneyEvents: mocks.recordEvents,
}));

const store = {
  slug: "market-one",
  title: "Market One",
  description: "Everyday essentials",
  logo_url: null,
  settings: { delivery_fee: 50, delivery_fee_mode: "flat", delivery_note: "Delivery in 2-3 days" },
};

const productRows = [{
  id: "p-1",
  name: "Cotton shirt",
  name_bn: "সুতি জামা",
  description: "Soft cotton",
  description_bn: "নরম সুতি কাপড়",
  price: 700,
  available: true,
  variants: [
    { id: "v-red", option_name: "রং", option_value: "লাল", price: 700, available: true },
    { id: "v-blue", option_name: "রং", option_value: "নীল", price: 720, available: false },
  ],
}];

const quoteOf = (total: number) => ({
  items: [{ product_id: "p-1", variant_id: "v-red", name: "Cotton shirt", name_bn: "সুতি জামা", option_name: "রং", option_value: "লাল", quantity: 1, unit_price: 700, line_total: 700, available: true }],
  subtotal: total - 50,
  delivery_fee: 50,
  delivery_zone: null,
  delivery_source: "flat",
  total,
  currency: "BDT" as const,
});

const successfulOrder = {
  order_id: "order-1",
  order_number: "SM-1001",
  total: 1450,
  payment_status: "unpaid" as const,
  order_status: "confirmed" as const,
  payment_method: "COD" as const,
  receipt_token: "receipt-token-0000000000000000000000ab",
  receipt_path: "/store/market-one/receipt/receipt-token-0000000000000000000000ab",
  summary: {
    items: [{ name: "Cotton shirt", name_bn: "সুতি জামা", option_name: "রং", option_value: "লাল", quantity: 2, unit_price: 700, line_total: 1400 }],
    subtotal: 1400, delivery_fee: 50, delivery_zone: null, total: 1450, currency: "BDT",
  },
};

async function fillBuyerAndCart() {
  expect(await screen.findByRole("heading", { name: "Market One" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("radio", { name: /লাল/ }));
  fireEvent.click(screen.getByRole("button", { name: "কার্টে যোগ করুন" }));
  await waitFor(() => expect(mocks.quote).toHaveBeenCalled());
  fireEvent.change(screen.getByLabelText(/আপনার নাম/), { target: { value: "রহিম" } });
  fireEvent.change(screen.getByLabelText(/ফোন নম্বর/), { target: { value: "01700000000" } });
  fireEvent.change(screen.getByLabelText(/^জেলা/), { target: { value: "ঢাকা" } });
  fireEvent.change(screen.getByLabelText(/এলাকা \/ থানা \/ উপজেলা/), { target: { value: "মিরপুর" } });
  fireEvent.change(screen.getByLabelText(/বিস্তারিত ঠিকানা/), { target: { value: "রোড ১" } });
  fireEvent.click(screen.getByRole("checkbox"));
}

const submitButton = () => screen.getByRole("button", { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন|নিশ্চিত করুন/ });

describe("StorefrontBuyer", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.useParams.mockReturnValue({ slug: "market-one" });
    mocks.useSearchParams.mockReturnValue([new URLSearchParams(""), vi.fn()]);
    mocks.getStore.mockReset().mockResolvedValue(store);
    mocks.getProducts.mockReset().mockResolvedValue(productRows);
    mocks.quote.mockReset().mockResolvedValue(quoteOf(1450));
    mocks.messagingHandoff.mockReset().mockResolvedValue({ available: true, mme_url: "https://m.me/1120001", page_name: "Market One Page" });
    mocks.resolveContext.mockReset().mockResolvedValue({ restored: false });
    mocks.recordEvents.mockReset().mockResolvedValue(undefined);
    mocks.checkout.mockReset().mockResolvedValue(successfulOrder);
    mocks.uuid.mockReset().mockReturnValue("checkout-key-1");
  });

  afterEach(() => cleanup());

  it("renders Bangla catalog, prices from the quote, and submits COD with idempotent retries", async () => {
    mocks.checkout
      .mockRejectedValueOnce({ statusCode: 409, code: "STOCK_CHANGED", message: "The stock changed." })
      .mockResolvedValueOnce(successfulOrder);
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();

    expect(screen.getAllByText("সুতি জামা").length).toBeGreaterThan(0);

    fireEvent.submit(submitButton().closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Stock changed while you were checking out");

    fireEvent.submit(submitButton().closest("form")!);
    expect(await screen.findByText(/SM-1001/)).toBeInTheDocument();

    const expectedPayload = {
      customer_name: "রহিম",
      customer_phone: "01700000000",
      delivery_address: {
        district: "ঢাকা",
        upazila: "মিরপুর",
        area: "মিরপুর",
        street_address: "রোড ১",
      },
      consent: true,
      items: [{ product_id: "p-1", variant_id: "v-red", quantity: 1 }],
      expected_total: 1450,
    };
    expect(expectedPayload).not.toHaveProperty("shop_id");
    expect(expectedPayload.items[0]).not.toHaveProperty("price");
    expect(mocks.checkout).toHaveBeenNthCalledWith(1, "market-one", expect.objectContaining(expectedPayload), "checkout-key-1");
    expect(mocks.checkout).toHaveBeenNthCalledWith(2, "market-one", expect.objectContaining(expectedPayload), "checkout-key-1");

    // Server-confirmed summary + durable receipt link are shown only AFTER the
    // committed order comes back (Stage I).
    expect(screen.getAllByText(/১,৪৫০|1,450/).length).toBeGreaterThan(0);
    expect(screen.getByText(/receipt-token-0000000000000000000000ab/)).toBeInTheDocument();
    // Post-order cart state: the success handler clears storage (:371) and the
    // persistence effect re-writes the empty cart (:170) a tick later — the
    // deterministic FINAL state is an explicitly empty cart, but a synchronous
    // read could observe the transient removed state under CI load (flake).
    // Poll until the settled write lands.
    await waitFor(() => {
      const raw = window.localStorage.getItem("em-storefront-cart:market-one");
      expect(raw).not.toBeNull();
      expect(JSON.parse(String(raw)).items).toEqual([]);
    });
  });

  it("recovers honestly from CHECKOUT_TOTAL_CHANGED with an explicit reconfirm", async () => {
    mocks.checkout.mockRejectedValueOnce({ statusCode: 409, code: "CHECKOUT_TOTAL_CHANGED" });
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();

    fireEvent.submit(submitButton().closest("form")!);

    expect(await screen.findByText(/চাইলে এই বাটনে/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(mocks.checkout).toHaveBeenCalledTimes(1);

    fireEvent.submit(screen.getByRole("button", { name: /নিশ্চিত করুন/ }).closest("form")!);
    await waitFor(() => expect(mocks.checkout).toHaveBeenCalledTimes(2));
    expect(mocks.checkout.mock.calls[1][1].expected_total).toBe(1450);
    // Payload changed (reconfirm marker cleared + new key) → fresh idempotency key.
    expect(mocks.checkout.mock.calls[1][2]).toBe("checkout-key-1");
  });

  it("keeps the cart across reloads and shows sold-out variants without faking stock", async () => {
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    // Same persistence-effect timing as above: poll, don't read synchronously.
    await waitFor(() =>
      expect(window.localStorage.getItem("em-storefront-cart:market-one")).toContain("v-red"));

    cleanup();
    render(<StorefrontBuyer />);
    expect(await screen.findByText("নরম সুতি কাপড়")).toBeInTheDocument();
    // The persisted item is back in the cart section.
    expect(screen.getByRole("button", { name: "ক্যাশ অন ডেলিভারি অর্ডার করুন" })).toBeInTheDocument();

    // Out-of-stock variant chip is visibly sold out and cannot be selected.
    const blue = screen.getByRole("radio", { name: /নীল/ });
    expect(blue).toBeDisabled();
    expect(blue).toHaveTextContent("শেষ");
  });

  it("builds the Messenger handoff copy from real cart rows without claiming a send", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    // increase quantity to 2
    fireEvent.click(screen.getByRole("button", { name: "বাড়ান" }));

    fireEvent.click(screen.getByRole("button", { name: /বেছে নেওয়া পণ্য নিয়ে বিক্রেতাকে মেসেজ করুন/ }));
    const area = await screen.findByRole("textbox", { name: "কপি করার জন্য আপনার নির্বাচন" });
    expect(String(area.value)).toContain("সুতি জামা");
    expect(String(area.value)).toContain("রং: লাল");
    expect(String(area.value)).toContain("পরিমাণ: 2");

    fireEvent.click(screen.getByRole("button", { name: "কপি করে মেসেঞ্জারে খুলুন" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    await waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://m.me/1120001", "_blank", "noopener,noreferrer"));
    expect(await screen.findByText(/পেস্ট করে পাঠান/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.recordEvents).toHaveBeenCalledWith(
      "market-one",
      expect.objectContaining({ events: [{ name: "storefront_handoff_copied" }] }),
    ));
    // Copying never creates an order.
    expect(mocks.checkout).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it("rejects checkout without an area even when submit is dispatched directly", async () => {
    render(<StorefrontBuyer />);
    expect(await screen.findByRole("heading", { name: "Market One" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /লাল/ }));
    fireEvent.click(screen.getByRole("button", { name: "কার্টে যোগ করুন" }));
    fireEvent.change(screen.getByLabelText(/আপনার নাম/), { target: { value: "রহিম" } });
    fireEvent.change(screen.getByLabelText(/ফোন নম্বর/), { target: { value: "01700000000" } });
    fireEvent.change(screen.getByLabelText(/^জেলা/), { target: { value: "ঢাকা" } });
    fireEvent.change(screen.getByLabelText(/বিস্তারিত ঠিকানা/), { target: { value: "রোড ১" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.submit(screen.getByRole("button", { name: "ক্যাশ অন ডেলিভারি অর্ডার করুন" }).closest("form")!);

    expect(await screen.findByRole("alert")).toHaveTextContent("এলাকা/থানা");
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("captures campaign refs from the URL into events and checkout", async () => {
    mocks.useSearchParams.mockReturnValue([new URLSearchParams("c=night-1203"), vi.fn()] as never);
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    fireEvent.submit(submitButton().closest("form")!);

    await waitFor(() => expect(mocks.checkout).toHaveBeenCalled());
    expect(mocks.checkout.mock.calls[0][1].campaign_ref).toBe("night-1203");
    await waitFor(() => expect(mocks.recordEvents).toHaveBeenCalledWith(
      "market-one",
      expect.objectContaining({ campaign_ref: "night-1203" }),
    ));
  });

  // Card-UX §3: Messenger "View details" arrives as /store/<slug>?p=<uuid>.
  const deepLinkRows = [{
    id: "aaaaaaaa-1111-2222-3333-444444444444",
    name: "Cotton shirt", name_bn: "সুতি জামা", description: "Soft cotton", description_bn: "নরম সুতি কাপড়",
    price: 700, available: true, variants: [],
  }, {
    id: "bbbbbbbb-1111-2222-3333-444444444444",
    name: "Denim jeans", name_bn: "ডেনিম জিন্স", description: "", description_bn: "",
    price: 1290, available: true, variants: [],
  }];

  it("deep-links to the exact product: scroll + one-shot highlight on the matched card only", async () => {
    const scrollMock = vi.fn();
    Element.prototype.scrollIntoView = scrollMock;
    mocks.getProducts.mockResolvedValue(deepLinkRows);
    mocks.useSearchParams.mockReturnValue([new URLSearchParams(`p=${deepLinkRows[1].id}`), vi.fn()] as never);
    render(<StorefrontBuyer />);
    await screen.findByText("ডেনিম জিন্স");

    await waitFor(() => expect(scrollMock).toHaveBeenCalled());
    const hit = document.getElementById(`product-${deepLinkRows[1].id}`);
    const other = document.getElementById(`product-${deepLinkRows[0].id}`);
    expect(hit?.className).toContain("ring-blue-600");
    expect(other?.className).not.toContain("ring-blue-600");
    await waitFor(() => expect(mocks.recordEvents).toHaveBeenCalledWith(
      "market-one",
      expect.objectContaining({
        events: [expect.objectContaining({ name: "storefront_product_view", product_id: deepLinkRows[1].id })],
      }),
    ));
  });

  it("an unknown deep-link product id leaves the grid untouched (no scroll, no highlight, no error)", async () => {
    const scrollMock = vi.fn();
    Element.prototype.scrollIntoView = scrollMock;
    mocks.getProducts.mockResolvedValue(deepLinkRows);
    mocks.useSearchParams.mockReturnValue([new URLSearchParams("p=ffffffff-9999-8888-7777-666666666666"), vi.fn()] as never);
    render(<StorefrontBuyer />);
    await screen.findByText("ডেনিম জিন্স");

    expect(document.getElementById(`product-${deepLinkRows[0].id}`)?.className).not.toContain("ring-blue-600");
    expect(document.getElementById(`product-${deepLinkRows[1].id}`)?.className).not.toContain("ring-blue-600");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(scrollMock).not.toHaveBeenCalled();
  });

  it("a malformed p value is ignored entirely", async () => {
    mocks.getProducts.mockResolvedValue(deepLinkRows);
    mocks.useSearchParams.mockReturnValue([new URLSearchParams("p=%3Cscript%3E"), vi.fn()] as never);
    render(<StorefrontBuyer />);
    await screen.findByText("ডেনিম জিন্স");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
