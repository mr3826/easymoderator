import "@testing-library/jest-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import AddProduct from "./AddProduct";

const { mockCreateProduct, mockUpdateProduct, mockGetProduct, mockGetCategories, mockUploadProductImage, mockGetProductVariants, mockSyncProductVariants } = vi.hoisted(() => ({
  mockCreateProduct: vi.fn(),
  mockUpdateProduct: vi.fn(),
  mockGetProduct: vi.fn(),
  mockGetCategories: vi.fn(),
  mockUploadProductImage: vi.fn(),
  mockGetProductVariants: vi.fn(),
  mockSyncProductVariants: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/api", () => ({
  apiClient: {
    createProduct: mockCreateProduct,
    updateProduct: mockUpdateProduct,
    getProduct: mockGetProduct,
    getCategories: mockGetCategories,
    uploadProductImage: mockUploadProductImage,
    getProductVariants: mockGetProductVariants,
    syncProductVariants: mockSyncProductVariants,
  },
}));

vi.mock("../lib/downscaleImage", () => ({ downscaleImage: vi.fn().mockResolvedValue("data:image/jpeg;base64,abc") }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const baseProduct = {
  id: "prod-1",
  name: "Test T-Shirt",
  price: 299,
  sku: "SKU-001",
  description: "A great shirt",
  category_id: "cat-1",
  quantity: 50,
  track_quantity: true,
  low_stock_threshold: 5,
  is_active: true,
  tags: ["cotton"],
  variants: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-02T00:00:00.000Z",
};

// Mirrors the B1 PUT /:id/variants result shape (evidence 05 §6): rows without
// an id are assigned one server-side; active quantities roll up into the
// parent aggregate for a tracked product.
function serverVariant(row: Record<string, unknown>, index: number) {
  return {
    id: (row.id as string) ?? `var-new-${index}`,
    product_id: "prod-1",
    shop_id: "shop-1",
    option_name: row.option_name as string,
    option_value: row.option_value as string,
    sku: (row.sku as string | null) ?? null,
    price: (row.price as number | null) ?? null,
    compare_at_price: (row.compare_at_price as number | null) ?? null,
    quantity: (row.quantity as number) ?? 0,
    is_active: row.is_active !== false,
    attributes: {},
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
  };
}

function syncResult(rows: Record<string, unknown>[]) {
  const variants = rows.map(serverVariant);
  const active = variants.filter((variant) => variant.is_active);
  const sum = active.reduce((total, variant) => total + variant.quantity, 0);
  return {
    product_id: "prod-1",
    variants,
    created: rows.filter((row) => !row.id).map((_, index) => `var-new-${index}`),
    updated: rows.filter((row) => row.id).map((row) => row.id as string),
    deactivated: [],
    product_quantity: sum,
    product_in_stock: sum > 0,
    previous_quantity: 0,
    stock_synced: sum,
    track_quantity: true,
  };
}

function renderAt(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([
    { path: "/products/add", element: <AddProduct /> },
    { path: "/products/:productId/edit", element: <AddProduct /> },
    { path: "/products/:productId", element: <div>Product detail destination</div> },
    { path: "/products", element: <div>Products index destination</div> },
  ], { initialEntries: [path] });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...result, router, queryClient };
}

function fillRequiredFields(name = "New product", price = "500") {
  fireEvent.change(screen.getByLabelText(/products\.form\.productName/), { target: { value: name } });
  fireEvent.change(screen.getByLabelText(/products\.detail\.sellingPrice/), { target: { value: price } });
}

function saveButton() {
  return screen.getByRole("button", { name: "common.save" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCreateProduct.mockResolvedValue({ ...baseProduct, id: "created-1" });
  mockUpdateProduct.mockResolvedValue(baseProduct);
  mockGetProduct.mockResolvedValue(baseProduct);
  mockGetCategories.mockResolvedValue([
    { id: "cat-1", name: "Clothing", parent_id: null, created_at: "", updated_at: "" },
    { id: "cat-2", name: "Shirts", parent_id: "cat-1", is_active: false, created_at: "", updated_at: "" },
  ]);
  mockUploadProductImage.mockResolvedValue("https://cdn.example/image.jpg");
  mockGetProductVariants.mockResolvedValue({ product_id: "prod-1", variants: [] });
  mockSyncProductVariants.mockImplementation((_id: string, rows: Record<string, unknown>[]) => Promise.resolve(syncResult(rows)));
  if (!URL.createObjectURL) {
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: vi.fn() });
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: vi.fn() });
  }
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-image");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AddProduct route editor", () => {
  it("renders one save action and only contract-supported controls", async () => {
    renderAt("/products/add");

    expect(await screen.findByRole("heading", { name: "products.form.essentials" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "common.save" })).toHaveLength(1);
    expect(screen.getByLabelText(/products\.form\.productName/)).toBeRequired();
    expect(screen.getByLabelText(/products\.detail\.sellingPrice/)).toBeRequired();
    expect(screen.queryByText(/products\.form\.(productCondition|warrantyInfo|expiryDate|packageDimensions|shippingClass|handlingTime|freeShipping|allowDiscounts|chargeTax|sendLowStockAlerts)/)).not.toBeInTheDocument();
  });

  it("creates a normalized payload without unsupported fields", async () => {
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fillRequiredFields("  Handloom kurta ", "1200");
    fireEvent.click(saveButton());

    await waitFor(() => expect(mockCreateProduct).toHaveBeenCalledTimes(1));
    const payload = mockCreateProduct.mock.calls[0][0];
    expect(payload).toEqual(expect.objectContaining({
      name: "Handloom kurta",
      price: 1200,
      description: null,
      category_id: null,
      sku: null,
      brand: null,
      tags: [],
      track_quantity: false,
      quantity: 0,
      low_stock_threshold: null,
      weight: null,
      weight_unit: null,
      is_active: true,
      images: [],
      image_url: null,
    }));
    expect(payload).not.toHaveProperty("variants");
    expect(mockCreateProduct.mock.calls[0][1]).toEqual(expect.any(String));
    for (const field of ["condition", "warranty", "expiry_date", "dimensions", "shipping_class", "handling_time", "free_shipping", "allow_discounts", "charge_tax", "send_low_stock_alert", "ai_generated", "confidence"]) {
      expect(payload).not.toHaveProperty(field);
    }
  });

  it("saves name_bn and comma-separated aliases normalized to the server contract (PE-12a)", async () => {
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fillRequiredFields("Cotton Saree", "1200");
    fireEvent.change(screen.getByLabelText("products.form.nameBn"), { target: { value: "  সুতি শাড়ি  " } });

    fireEvent.click(screen.getByRole("button", { name: /products.form.additionalDetails/ }));
    const aliasInput = screen.getByLabelText("products.form.aliases");
    fireEvent.change(aliasInput, { target: { value: "শাড়ি, saree,SAREE " } });
    fireEvent.click(screen.getByRole("button", { name: "products.form.addAlias" }));

    expect(screen.getByText("শাড়ি")).toBeInTheDocument();
    expect(screen.getByText("saree")).toBeInTheDocument();
    expect(screen.queryByText("SAREE")).not.toBeInTheDocument();

    fireEvent.click(saveButton());
    await waitFor(() => expect(mockCreateProduct).toHaveBeenCalledTimes(1));
    expect(mockCreateProduct.mock.calls[0][0]).toEqual(expect.objectContaining({
      name_bn: "সুতি শাড়ি",
      aliases: ["শাড়ি", "saree"],
    }));
  });

  it("blocks alias additions beyond the 10-entry cap", async () => {
    const { toast } = await import("sonner");
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fireEvent.click(screen.getByRole("button", { name: /products.form.additionalDetails/ }));

    fireEvent.change(screen.getByLabelText("products.form.aliases"), {
      target: { value: Array.from({ length: 11 }, (_, index) => `alias-${index}`).join(", ") },
    });
    fireEvent.click(screen.getByRole("button", { name: "products.form.addAlias" }));

    expect(toast.error).toHaveBeenCalledWith("products.form.errors.tooManyAliases");
    expect(screen.queryByText("alias-0")).not.toBeInTheDocument();
  });

  it("loads saved name_bn and aliases into the editor", async () => {
    mockGetProduct.mockResolvedValue({
      ...baseProduct,
      name_bn: "সুতি শাড়ি",
      aliases: ["শাড়ি", "saree"],
    });
    renderAt("/products/prod-1/edit");
    await screen.findByDisplayValue("Test T-Shirt");

    expect(screen.getByDisplayValue("সুতি শাড়ি")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /products.form.additionalDetails/ }));
    expect(screen.getByText("শাড়ি")).toBeInTheDocument();
    expect(screen.getByText("saree")).toBeInTheDocument();

    // Unchanged fields must not leak into the patch — only an explicit clear does.
    fireEvent.change(screen.getByLabelText("products.form.nameBn"), { target: { value: "" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockUpdateProduct).toHaveBeenCalledWith("prod-1", { name_bn: null }));
  });

  it("loads the authoritative edit product, shows legacy options read-only, and submits only dirty scalar fields", async () => {
    mockGetProduct.mockResolvedValue({
      ...baseProduct,
      images: ["https://cdn.example/one.jpg", "https://cdn.example/two.jpg"],
      variants: [{ name: "Size", options: ["S", "M"], price_adjustment: 0, sku: "SIZE" }],
    });
    renderAt("/products/prod-1/edit");

    expect(await screen.findByDisplayValue("Test T-Shirt")).toBeInTheDocument();
    expect(mockGetProduct).toHaveBeenCalledWith("prod-1");
    // Edit mode shows the AUTHORITATIVE relational editor. The legacy blob
    // group is read-only (never converted into a sellable row) and the old
    // cartesian group editor is gone.
    expect(await screen.findByText("products.form.variants.legacyNote")).toBeInTheDocument();
    expect(screen.getByText("Size: S, M")).toBeInTheDocument();
    expect(screen.queryByLabelText("products.form.priceAdjustment")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "products.form.addVariantGroup" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "products.form.variants.add" })).toBeInTheDocument();
    // No relational rows yet → the empty authoritative editor offers a first row.
    expect(await screen.findByText("products.form.variants.empty")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("common.description"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("products.columns.category"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "products.form.clearImages" }));
    fireEvent.click(saveButton());

    await waitFor(() => expect(mockUpdateProduct).toHaveBeenCalledTimes(1));
    const patch = mockUpdateProduct.mock.calls[0][1];
    expect(patch).toEqual({ description: null, category_id: null, images: [], image_url: null });
    // The legacy blob is never sent, and untouched variants trigger no PUT sync.
    expect(patch).not.toHaveProperty("variants");
    expect(mockSyncProductVariants).not.toHaveBeenCalled();
    expect(mockCreateProduct).not.toHaveBeenCalled();
  });

  it("keeps an inactive category association selectable with its hierarchy path", async () => {
    mockGetProduct.mockResolvedValue({ ...baseProduct, category_id: "cat-2" });
    renderAt("/products/prod-1/edit");

    const category = await screen.findByLabelText("products.columns.category") as HTMLSelectElement;
    expect(category.value).toBe("cat-2");
    expect(screen.getByRole("option", { name: "Clothing / Shirts (products.form.inactiveCategory)" })).toBeInTheDocument();
    expect(mockGetCategories).toHaveBeenCalledWith({ include_inactive: true });
  });

  it("shows field-level validation and keeps name and price as the only required values", async () => {
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });

    fireEvent.click(saveButton());

    expect(await screen.findByText("products.form.errors.nameRequired")).toBeInTheDocument();
    expect(screen.getByText("products.form.errors.priceInvalid")).toBeInTheDocument();
    expect(mockCreateProduct).not.toHaveBeenCalled();

    fillRequiredFields("Valid", "20");
    fireEvent.change(screen.getByLabelText(/products\.form\.lowStockThreshold/), { target: { value: "1.5" } });
    fireEvent.click(saveButton());
    expect(await screen.findByText("products.form.errors.thresholdInvalid")).toBeInTheDocument();
    expect(mockCreateProduct).not.toHaveBeenCalled();
  });

  it("focuses a blank variant group name before submitting option metadata", async () => {
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fillRequiredFields("Variant product", "50");
    fireEvent.click(screen.getByRole("button", { name: "products.form.addVariantGroup" }));
    fireEvent.click(saveButton());

    expect(await screen.findByText("products.form.errors.variantNameRequired")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("products.form.variantName")));
    expect(mockCreateProduct).not.toHaveBeenCalled();
  });

  it("prevents synchronous duplicate create submissions", async () => {
    let release: ((product: typeof baseProduct) => void) | undefined;
    mockCreateProduct.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fillRequiredFields("One request", "100");

    act(() => {
      fireEvent.click(saveButton());
      fireEvent.click(saveButton());
    });
    expect(mockCreateProduct).toHaveBeenCalledTimes(1);

    await act(async () => {
      release?.(baseProduct);
    });
  });

  it("keeps entered values after a failed save so the request can be retried", async () => {
    mockCreateProduct
      .mockRejectedValueOnce(new Error("Temporary save failure"))
      .mockResolvedValueOnce({ ...baseProduct, id: "created-after-retry" });
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fillRequiredFields("Recoverable product", "77");
    fireEvent.click(saveButton());

    expect(await screen.findByText("Temporary save failure")).toBeInTheDocument();
    expect(screen.getByLabelText(/products\.form\.productName/)).toHaveValue("Recoverable product");
    expect(screen.getByLabelText(/products\.detail\.sellingPrice/)).toHaveValue(77);
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockCreateProduct).toHaveBeenCalledTimes(2));
    expect(mockCreateProduct.mock.calls[0][1]).toBe(mockCreateProduct.mock.calls[1][1]);
  });

  it("blocks saving during image upload, shows progress, and retries a failed upload", async () => {
    let failFirstUpload: (() => void) | undefined;
    mockUploadProductImage
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failFirstUpload = () => reject(new Error("Temporary upload error"));
      }))
      .mockResolvedValueOnce("https://cdn.example/retried.jpg");
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });

    const picker = screen.getByLabelText("products.form.chooseFiles") as HTMLInputElement;
    const image = new File(["image"], "shirt.jpg", { type: "image/jpeg" });
    fireEvent.change(picker, { target: { files: [image] } });
    expect(await screen.findByText("products.form.imagesStillUploading")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "products.form.imageUploading" })).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(mockCreateProduct).not.toHaveBeenCalled();

    await waitFor(() => expect(mockUploadProductImage).toHaveBeenCalledTimes(1));
    await act(async () => { failFirstUpload?.(); });
    await waitFor(() => expect(screen.getByText("Temporary upload error")).toBeInTheDocument());
    expect(saveButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    await waitFor(() => expect(mockUploadProductImage).toHaveBeenCalledTimes(2));

    fillRequiredFields("Image item", "50");
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockCreateProduct).toHaveBeenCalledWith(expect.objectContaining({
      images: ["https://cdn.example/retried.jpg"],
      image_url: "https://cdn.example/retried.jpg",
    }), expect.any(String)));
  });

  it("keeps new uploads interleaved with existing images and updates the primary image", async () => {
    mockGetProduct.mockResolvedValue({
      ...baseProduct,
      images: ["https://cdn.example/first.jpg", "https://cdn.example/second.jpg"],
    });
    mockUploadProductImage.mockResolvedValue("https://cdn.example/new.jpg");
    renderAt("/products/prod-1/edit");
    await screen.findByDisplayValue("Test T-Shirt");

    const image = new File(["new image"], "new.jpg", { type: "image/jpeg" });
    fireEvent.change(screen.getByLabelText("products.form.chooseFiles"), { target: { files: [image] } });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(3));
    expect(mockUploadProductImage).toHaveBeenCalledTimes(1);

    let earlierButtons = screen.getAllByRole("button", { name: "products.form.moveImageEarlier" });
    fireEvent.click(earlierButtons[2]);
    earlierButtons = screen.getAllByRole("button", { name: "products.form.moveImageEarlier" });
    fireEvent.click(earlierButtons[1]);
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(screen.getAllByRole("img")[0]).toHaveAttribute("src", "https://cdn.example/new.jpg");
    fireEvent.click(saveButton());

    await waitFor(() => expect(mockUpdateProduct).toHaveBeenCalledWith("prod-1", {
      images: ["https://cdn.example/new.jpg", "https://cdn.example/first.jpg", "https://cdn.example/second.jpg"],
      image_url: "https://cdn.example/new.jpg",
    }));
  });

  it("blocks SPA navigation and beforeunload until changes are discarded", async () => {
    renderAt("/products/add");
    await screen.findByRole("heading", { name: "products.form.essentials" });
    fireEvent.change(screen.getByLabelText(/products\.form\.productName/), { target: { value: "Unsaved" } });

    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(await screen.findByRole("alertdialog", { name: "products.form.unsavedChangesTitle" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "products.form.stayOnEditor" }));
    expect(screen.getByRole("heading", { name: "products.form.essentials" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "products.form.discardChanges" }));
    expect(await screen.findByText("Products index destination")).toBeInTheDocument();
  });

  it("seeds the authoritative relational rows for editing and syncs the full set on save", async () => {
    mockGetProduct.mockResolvedValue({
      ...baseProduct,
      product_variants: [{ id: "rel-1", quantity: 4, is_active: true, option_name: "Size", option_value: "M" }],
      variants: [{ name: "Color", options: ["Blue"] }],
    });
    mockGetProductVariants.mockResolvedValue({
      product_id: "prod-1",
      variants: [{ id: "rel-1", product_id: "prod-1", option_name: "Size", option_value: "M", sku: null, price: null, compare_at_price: null, quantity: 4, is_active: true, attributes: {} }],
    });
    renderAt("/products/prod-1/edit");

    // The saved relational row loads into editable fields (server authority).
    expect(await screen.findByDisplayValue("Size")).toBeInTheDocument();
    expect(screen.getByDisplayValue("M")).toBeInTheDocument();
    // The ambiguous legacy blob stays read-only and is never auto-converted.
    expect(screen.getByText("products.form.variants.legacyNote")).toBeInTheDocument();
    expect(screen.getByText("Color: Blue")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "products.form.addVariantGroup" })).not.toBeInTheDocument();

    // Raise the existing row's stock and add a new concrete combination, then save.
    const quantityInputs = screen.getAllByLabelText(/products\.form\.variants\.quantityLabel/);
    fireEvent.change(quantityInputs[0], { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "products.form.variants.add" }));
    const nameInputs = screen.getAllByLabelText(/products\.form\.variants\.nameLabel/);
    const valueInputs = screen.getAllByLabelText(/products\.form\.variants\.valueLabel/);
    fireEvent.change(nameInputs[1], { target: { value: "Size" } });
    fireEvent.change(valueInputs[1], { target: { value: "L" } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(mockSyncProductVariants).toHaveBeenCalledTimes(1));
    expect(mockSyncProductVariants).toHaveBeenCalledWith("prod-1", [
      expect.objectContaining({ id: "rel-1", option_name: "Size", option_value: "M", quantity: 9, is_active: true }),
      expect.objectContaining({ option_name: "Size", option_value: "L", quantity: 0, is_active: true }),
    ]);
    // A variant-only edit must not touch the product blob or scalar patch.
    expect(mockUpdateProduct).not.toHaveBeenCalled();
    const syncPayload = mockSyncProductVariants.mock.calls[0][1];
    expect(syncPayload.every((item: Record<string, unknown>) => !("attributes" in item))).toBe(true);
    expect(await screen.findByText("Product detail destination")).toBeInTheDocument();
  });

  it("deactivates an existing variant without hard-deleting it", async () => {
    mockGetProduct.mockResolvedValue(baseProduct);
    mockGetProductVariants.mockResolvedValue({
      product_id: "prod-1",
      variants: [{ id: "rel-1", product_id: "prod-1", option_name: "Size", option_value: "M", sku: null, price: null, compare_at_price: null, quantity: 4, is_active: true, attributes: {} }],
    });
    renderAt("/products/prod-1/edit");

    await screen.findByDisplayValue("M");
    fireEvent.click(screen.getByRole("button", { name: "products.form.variants.deactivate" }));
    fireEvent.click(saveButton());

    await waitFor(() => expect(mockSyncProductVariants).toHaveBeenCalledWith("prod-1", [
      expect.objectContaining({ id: "rel-1", is_active: false }),
    ]));
  });

  it("blocks the save with an inline error when a variant combination is duplicated", async () => {
    mockGetProduct.mockResolvedValue(baseProduct);
    mockGetProductVariants.mockResolvedValue({ product_id: "prod-1", variants: [] });
    renderAt("/products/prod-1/edit");

    await screen.findByText("products.form.variants.empty");
    fireEvent.click(screen.getByRole("button", { name: "products.form.variants.add" }));
    fireEvent.click(screen.getByRole("button", { name: "products.form.variants.add" }));
    const nameInputs = screen.getAllByLabelText(/products\.form\.variants\.nameLabel/);
    const valueInputs = screen.getAllByLabelText(/products\.form\.variants\.valueLabel/);
    fireEvent.change(nameInputs[0], { target: { value: "Size" } });
    fireEvent.change(valueInputs[0], { target: { value: "M" } });
    fireEvent.change(nameInputs[1], { target: { value: "size" } });
    fireEvent.change(valueInputs[1], { target: { value: "m" } });
    fireEvent.click(saveButton());

    expect(await screen.findAllByText("products.form.variants.errors.duplicateOption")).toHaveLength(2);
    expect(mockSyncProductVariants).not.toHaveBeenCalled();
  });

  it("maps a server 409 SKU conflict on sync to localized copy and stays on the editor", async () => {
    mockGetProductVariants.mockResolvedValue({ product_id: "prod-1", variants: [] });
    mockSyncProductVariants.mockRejectedValueOnce({ code: "PRODUCT_VARIANT_SKU_CONFLICT", statusCode: 409, type: "CONFLICT", message: "raw" });
    renderAt("/products/prod-1/edit");

    await screen.findByText("products.form.variants.empty");
    fireEvent.click(screen.getByRole("button", { name: "products.form.variants.add" }));
    fireEvent.change(screen.getByLabelText(/products\.form\.variants\.nameLabel/), { target: { value: "Size" } });
    fireEvent.change(screen.getByLabelText(/products\.form\.variants\.valueLabel/), { target: { value: "XL" } });
    fireEvent.click(saveButton());

    expect(await screen.findByText("products.form.variants.errors.duplicateSku")).toBeInTheDocument();
    expect(screen.queryByText("Product detail destination")).not.toBeInTheDocument();
  });

  it("preserves legacy string variants as read-only descriptive options in edit mode", async () => {
    mockGetProduct.mockResolvedValue({ ...baseProduct, variants: ["Small", "Large"] });
    renderAt("/products/prod-1/edit");

    expect(await screen.findByText("products.form.variants.legacyNote")).toBeInTheDocument();
    expect(screen.getByText("Small")).toBeInTheDocument();
    expect(screen.getByText("Large")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "products.form.addVariantGroup" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "products.form.variants.add" })).toBeInTheDocument();
  });
});
