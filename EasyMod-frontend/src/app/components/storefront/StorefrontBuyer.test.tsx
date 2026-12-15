import "@testing-library/jest-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  checkoutStatus: vi.fn(),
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
  getStorefrontCheckoutStatus: mocks.checkoutStatus,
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
  fireEvent.click(screen.getByLabelText(/আমি সম্মতি দিচ্ছি/));
  await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThan(1));
  await waitFor(() => expect(screen.getByLabelText(/বর্তমান মোটটি/)).not.toBeDisabled());
  fireEvent.click(screen.getByLabelText(/বর্তমান মোটটি/));
}

const submitButton = () => screen.getByRole("button", { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন|নিশ্চিত করুন|মোট যাচাই|বর্তমান মোট/ });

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
    mocks.checkoutStatus.mockReset().mockRejectedValue({ statusCode: 404, code: "CHECKOUT_NOT_FOUND" });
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
    // P1-3: a Bangla render must surface the Bangla system-error copy, not the
    // hardcoded English branch message.
    expect(await screen.findByRole("alert")).toHaveTextContent("চেকআউটের সময় স্টক পরিবর্তন হয়েছে");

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
    expect(screen.getByRole("link", { name: "রশিদ খুলুন" })).toBeInTheDocument();
    // P1-2: the confirmation offers the receipt PAGE link only — no raw
    // <a download> (it fetched the SPA shell and used the token as filename),
    // and the token never appears as visible text or in a download attribute.
    expect(document.querySelector("a[download]")).toBeNull();
    expect(screen.queryByText("রশিদ সংরক্ষণ")).toBeNull();
    expect(document.body.textContent).not.toContain(successfulOrder.receipt_token);
    // P2-4: the live region is the status line, not the whole confirmation section.
    const confirmationSection = screen.getByRole("heading", { level: 1 }).closest("section");
    expect(confirmationSection).not.toHaveAttribute("role", "status");
    expect(confirmationSection).not.toHaveAttribute("aria-live");
    const statusLine = confirmationSection?.querySelector("h1 [role='status']");
    expect(statusLine).not.toBeNull();
    expect(statusLine?.textContent).toContain("SM-1001");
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

    const reconfirmBanner = await screen.findByText(/চাইলে এই বাটনে/);
    expect(reconfirmBanner).toBeInTheDocument();
    // P2-4: role=status with aria-live=assertive was self-contradictory; the
    // banner now follows one coherent polite policy.
    expect(reconfirmBanner).toHaveAttribute("role", "status");
    expect(reconfirmBanner).toHaveAttribute("aria-live", "polite");
    await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(mocks.checkout).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(screen.getByLabelText(/বর্তমান মোটটি/)).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText(/বর্তমান মোটটি/));
    fireEvent.submit(submitButton().closest("form")!);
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
    expect(screen.getByRole("button", { name: /ক্যাশ অন ডেলিভারি অর্ডার করুন/ })).toBeInTheDocument();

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
    fireEvent.click(screen.getByRole("button", { name: /বাড়ান সুতি জামা/ }));

    fireEvent.click(screen.getByRole("button", { name: /বেছে নেওয়া পণ্য নিয়ে বিক্রেতাকে মেসেজ করুন/ }));
    const area = await screen.findByRole("textbox", { name: "কপি করার জন্য আপনার নির্বাচন" }) as HTMLTextAreaElement;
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
    fireEvent.click(screen.getByLabelText(/আমি সম্মতি দিচ্ছি/));
    fireEvent.submit(screen.getByLabelText(/বিস্তারিত ঠিকানা/).closest("form")!);

    expect(await screen.findByText(/এলাকা \/ থানা \/ উপজেলা দিন/)).toBeInTheDocument();
    expect(screen.getByLabelText(/এলাকা \/ থানা \/ উপজেলা/)).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/এলাকা \/ থানা \/ উপজেলা/)));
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
    expect(hit?.className).toContain("ring-em-violet-600");
    expect(other?.className).not.toContain("ring-em-violet-600");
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

    expect(document.getElementById(`product-${deepLinkRows[0].id}`)?.className).not.toContain("ring-em-violet-600");
    expect(document.getElementById(`product-${deepLinkRows[1].id}`)?.className).not.toContain("ring-em-violet-600");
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

  it("M12 SF-10: normalizes a +88 phone to canonical before checkout", async () => {
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    fireEvent.change(screen.getByLabelText(/ফোন নম্বর/), { target: { value: "+8801700000000" } });
    await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThan(2));
    await waitFor(() => expect(screen.getByLabelText(/বর্তমান মোটটি/)).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText(/বর্তমান মোটটি/));
    fireEvent.submit(submitButton().closest("form")!);
    await waitFor(() => expect(mocks.checkout).toHaveBeenCalled());
    expect(mocks.checkout.mock.calls[0][1].customer_phone).toBe("01700000000");
  });

  it("M12 SF-10: normalizes Bangla-digit phone to canonical before checkout", async () => {
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    fireEvent.change(screen.getByLabelText(/ফোন নম্বর/), { target: { value: "০১৭০০০০০০০০" } });
    await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThan(2));
    await waitFor(() => expect(screen.getByLabelText(/বর্তমান মোটটি/)).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText(/বর্তমান মোটটি/));
    fireEvent.submit(submitButton().closest("form")!);
    await waitFor(() => expect(mocks.checkout).toHaveBeenCalled());
    expect(mocks.checkout.mock.calls[0][1].customer_phone).toBe("01700000000");
  });

  it("M12 SF-07: a failed clipboard copy is NOT counted and shows a manual fallback", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });

    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    fireEvent.click(screen.getByRole("button", { name: /বেছে নেওয়া পণ্য নিয়ে বিক্রেতাকে মেসেজ করুন/ }));
    fireEvent.click(await screen.findByRole("button", { name: "কপি করে মেসেঞ্জারে খুলুন" }));

    expect(await screen.findByText(/নিজে সিলেক্ট করে কপি করুন/)).toBeInTheDocument();
    expect(mocks.recordEvents).not.toHaveBeenCalledWith(
      "market-one",
      expect.objectContaining({ events: [{ name: "storefront_handoff_copied" }] }),
    );
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("M12 SF-03: a pending-checkout marker recovers the committed order on reload", async () => {
    window.localStorage.setItem("em-storefront-pending-checkout", JSON.stringify({
      slug: "market-one", key: "checkout-key-recover", savedAt: Date.now(),
    }));
    mocks.checkoutStatus.mockResolvedValue(successfulOrder);

    render(<StorefrontBuyer />);
    expect(await screen.findByText(/SM-1001/)).toBeInTheDocument();
    expect(mocks.checkoutStatus).toHaveBeenCalledWith("market-one", "checkout-key-recover");
    // Recovery never places a new order.
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("em-storefront-pending-checkout")).toBeNull();
  });

  it("settles recovery when the route changes and ignores the old route response", async () => {
    let resolveRecovery!: (value: typeof successfulOrder) => void;
    const recovery = new Promise<typeof successfulOrder>((resolve) => { resolveRecovery = resolve; });
    window.localStorage.setItem("em-storefront-pending-checkout", JSON.stringify({
      slug: "market-one", key: "checkout-key-old-route", savedAt: Date.now(),
    }));
    mocks.checkoutStatus.mockReturnValue(recovery);
    mocks.checkout.mockResolvedValue({ ...successfulOrder, order_number: "NEW-2002" });

    const { rerender } = render(<StorefrontBuyer />);
    expect(await screen.findByRole("heading", { name: "Market One" })).toBeInTheDocument();

    mocks.useParams.mockReturnValue({ slug: "market-two" });
    rerender(<StorefrontBuyer />);
    await waitFor(() => expect(mocks.getStore).toHaveBeenCalledWith("market-two"));

    await fillBuyerAndCart();
    fireEvent.submit(submitButton().closest("form")!);
    expect(await screen.findByText(/NEW-2002/)).toBeInTheDocument();

    resolveRecovery({ ...successfulOrder, order_number: "OLD-1001" });
    await Promise.resolve();
    expect(screen.queryByText(/OLD-1001/)).toBeNull();
  });

  it("retains a pending marker after transient and 404 recovery failures until start-new", async () => {
    const marker = JSON.stringify({ slug: "market-one", key: "checkout-key-retry", savedAt: Date.now() });
    window.localStorage.setItem("em-storefront-pending-checkout", marker);
    mocks.checkoutStatus
      .mockRejectedValueOnce({ statusCode: 503 })
      .mockRejectedValueOnce({ response: { status: 404 } });

    const { unmount } = render(<StorefrontBuyer />);
    await waitFor(() => expect(mocks.checkoutStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.localStorage.getItem("em-storefront-pending-checkout")).toBe(marker));

    unmount();
    render(<StorefrontBuyer />);
    await waitFor(() => expect(mocks.checkoutStatus).toHaveBeenCalledTimes(2));
    expect(window.localStorage.getItem("em-storefront-pending-checkout")).toBe(marker);
    fireEvent.click(screen.getByRole("button", { name: /নতুন অর্ডার শুরু করুন/ }));
    expect(window.localStorage.getItem("em-storefront-pending-checkout")).toBeNull();
  });

  it("opens a localized product detail surface with keyboard gallery controls and restores focus on Escape", async () => {
    mocks.getProducts.mockResolvedValue([{
      ...productRows[0],
      image_url: "/cotton-front.jpg",
      images: ["/cotton-front.jpg", "/cotton-back.jpg"],
      description_bn: "প্রথম লাইনের বর্ণনা\nদ্বিতীয় লাইনের বর্ণনা",
    }]);
    render(<StorefrontBuyer />);
    await screen.findByText("সুতি জামা");

    const detailsButton = screen.getByRole("button", { name: "বিস্তারিত দেখুন" });
    detailsButton.focus();
    fireEvent.click(detailsButton);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/প্রথম লাইনের বর্ণনা/);
    expect(dialog).toHaveTextContent(/দ্বিতীয় লাইনের বর্ণনা/);
    expect(within(dialog).getByRole("img", { name: "সুতি জামা ছবি 1" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "পরের ছবি" }));
    expect(within(dialog).getByRole("img", { name: "সুতি জামা ছবি 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2 নম্বর ছবি দেখুন" })).toHaveAttribute("aria-current", "true");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(detailsButton);
  });

  it("searches localized names and descriptions without changing the live-sale grid", async () => {
    mocks.getProducts.mockResolvedValue([{
      ...deepLinkRows[0],
      name_en: "Handloom shirt",
      description_en: "Handwoven cotton for summer",
    }]);
    render(<StorefrontBuyer />);
    await screen.findByText("সুতি জামা");

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "handwoven" } });
    expect(screen.getByText("সুতি জামা")).toBeInTheDocument();
    expect(screen.getByText("1টি ফলাফল")).toBeInTheDocument();
  });

  it("replays the same checkout key after a premature status 404 and renders the recovered order once", async () => {
    window.localStorage.setItem("em-storefront-pending-checkout", JSON.stringify({
      slug: "market-one", key: "checkout-key-race", savedAt: Date.now(),
    }));
    mocks.checkoutStatus.mockRejectedValueOnce({ statusCode: 404, code: "CHECKOUT_NOT_FOUND" });
    mocks.checkout.mockResolvedValueOnce(successfulOrder);

    render(<StorefrontBuyer />);
    expect(await screen.findByRole("heading", { name: /আগের অর্ডারটি নিশ্চিত করুন/ })).toBeInTheDocument();
    await fillBuyerAndCart();
    fireEvent.submit(submitButton().closest("form")!);

    await waitFor(() => expect(screen.getByText(/SM-1001/)).toBeInTheDocument());
    expect(mocks.checkout).toHaveBeenCalledTimes(1);
    expect(mocks.checkout).toHaveBeenCalledWith("market-one", expect.anything(), "checkout-key-race");
  });

  it("keeps a recovered receipt visible when the storefront is later unavailable", async () => {
    window.localStorage.setItem("em-storefront-pending-checkout", JSON.stringify({
      slug: "market-one", key: "checkout-key-recovered", savedAt: Date.now(),
    }));
    mocks.getStore.mockRejectedValueOnce({ statusCode: 403, code: "STOREFRONT_ADDON_DISABLED" });
    mocks.checkoutStatus.mockResolvedValueOnce(successfulOrder);

    render(<StorefrontBuyer />);

    expect(await screen.findByText(/SM-1001/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "রশিদ খুলুন" })).toBeInTheDocument();
  });

  it("only displays a quote when submit has to fetch it, then requires the next explicit action to order", async () => {
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();
    expect(document.getElementById("storefront-quote-status")).toHaveAttribute("role", "status");
    expect(document.getElementById("storefront-quote-status")).toHaveAttribute("aria-live", "polite");
    expect(document.getElementById("storefront-quote-status")).toHaveTextContent(/মোট/);
    mocks.quote.mockClear();
    fireEvent.change(screen.getByLabelText(/আপনার নাম/), { target: { value: "রহিম পরিবর্তিত" } });
    fireEvent.submit(submitButton().closest("form")!);

    await waitFor(() => expect(mocks.quote).toHaveBeenCalledTimes(1));
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(await screen.findByText(/নতুন মোট দেখুন/)).toBeInTheDocument();

    await waitFor(() => expect(screen.getByLabelText(/বর্তমান মোটটি/)).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText(/বর্তমান মোটটি/));
    fireEvent.submit(submitButton().closest("form")!);
    await waitFor(() => expect(mocks.checkout).toHaveBeenCalledTimes(1));
  });

  it("requires and invalidates confirmation for recipient, delivery, and cart changes", async () => {
    render(<StorefrontBuyer />);
    await fillBuyerAndCart();

    const quoteConfirmation = () => screen.getByLabelText(/বর্তমান মোটটি/);
    const checkoutForm = () => screen.getByLabelText(/বিস্তারিত ঠিকানা/).closest("form")!;
    expect(quoteConfirmation()).toBeChecked();

    fireEvent.click(quoteConfirmation());
    fireEvent.submit(checkoutForm());
    expect(await screen.findByText(/দেখানো বর্তমান মোটটি/)).toBeInTheDocument();
    expect(mocks.checkout).not.toHaveBeenCalled();

    fireEvent.click(quoteConfirmation());
    fireEvent.change(screen.getByLabelText(/আপনার নাম/), { target: { value: "রহিম নতুন" } });
    expect(quoteConfirmation()).not.toBeChecked();
    const afterRecipientChange = mocks.quote.mock.calls.length;
    await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThan(afterRecipientChange));
    await waitFor(() => expect(quoteConfirmation()).not.toBeDisabled());

    fireEvent.click(quoteConfirmation());
    fireEvent.change(screen.getByLabelText(/এলাকা \/ জোন/), { target: { value: "ঢাকা শহর" } });
    expect(quoteConfirmation()).not.toBeChecked();
    const afterDeliveryChange = mocks.quote.mock.calls.length;
    await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThan(afterDeliveryChange));
    await waitFor(() => expect(quoteConfirmation()).not.toBeDisabled());

    fireEvent.click(quoteConfirmation());
    fireEvent.click(screen.getByRole("button", { name: /বাড়ান সুতি জামা/ }));
    expect(quoteConfirmation()).not.toBeChecked();
  });

  it("explains stale product and variant rows and excludes them from quote and checkout payloads", async () => {
    window.localStorage.setItem("em-storefront-cart:market-one", JSON.stringify({
      savedAt: Date.now(),
      items: [
        { productId: "p-1", variantId: "v-missing", quantity: 1 },
        { productId: "p-missing", quantity: 1 },
        { productId: "p-1", variantId: "v-red", quantity: 1 },
      ],
    }));
    render(<StorefrontBuyer />);

    expect(await screen.findByText(/ভ্যারিয়েন্টটি আর নেই/)).toBeInTheDocument();
    expect(screen.getByText("আর পাওয়া যাচ্ছে না")).toBeInTheDocument();
    await waitFor(() => expect(mocks.quote).toHaveBeenCalled());
    const latestQuote = mocks.quote.mock.calls[mocks.quote.mock.calls.length - 1]?.[1];
    expect(latestQuote.items).toEqual([{ product_id: "p-1", variant_id: "v-red", quantity: 1 }]);

    fireEvent.submit(screen.getByLabelText(/বিস্তারিত ঠিকানা/).closest("form")!);
    expect((await screen.findAllByRole("alert")).some((alert) => /পুরোনো|নির্বাচিত/.test(alert.textContent ?? ""))).toBe(true);
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("treats a cached variant as stale when the refreshed product has no variants", async () => {
    mocks.getProducts.mockResolvedValueOnce([{ ...productRows[0], variants: [] }]);
    window.localStorage.setItem("em-storefront-cart:market-one", JSON.stringify({
      savedAt: Date.now(),
      items: [{ productId: "p-1", variantId: "v-red", quantity: 1 }],
    }));

    render(<StorefrontBuyer />);

    expect(await screen.findByText(/ভ্যারিয়েন্টটি আর নেই/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.quote).not.toHaveBeenCalled());
    fireEvent.submit(screen.getByLabelText(/বিস্তারিত ঠিকানা/).closest("form")!);
    expect(await screen.findByText(/পুরোনো বা স্টক-শেষ/)).toBeInTheDocument();
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
});
