/**
 * Product & Category API Domain
 */

import { httpClient } from '@/shared/lib/http/client';
import type { ApiResponse } from '../types/common';
import type { StockExceptions } from '../types/dashboard';
import type {
  Product,
  Category,
  CreateProductPayload,
  ProductOverview,
  ProductExtractResult,
  ProductUploadPayload,
  UpdateProductPayload,
  ProductVariantListResult,
  ProductVariantSyncItem,
  ProductVariantsSyncResult,
} from '../types/product';
import type { AxiosResponse } from 'axios';

/**
 * Get all products with optional filtering
 * @param params - Optional query parameters for filtering, pagination, and sorting
 * @returns Promise resolving to array of products
 * @throws {Error} When product retrieval fails
 * @example
 * ```typescript
 * const products = await getProducts({ category: 'electronics', page: 1, limit: 10 });
 * ```
 */
export async function getProducts(params?: Record<string, unknown>): Promise<Product[]> {
  const response: AxiosResponse<ApiResponse<Product[]>> = await httpClient.get('/api/product', {
    params,
  });
  return response.data.data;
}

/**
 * Get single product by ID
 * @param productId - Unique identifier of the product to retrieve
 * @returns Promise resolving to product object
 * @throws {Error} When product not found or retrieval fails
 * @example
 * ```typescript
 * const product = await getProduct('prod123');
 * console.log(product.name);
 * ```
 */
export async function getProduct(productId: string): Promise<Product> {
  const response: AxiosResponse<ApiResponse<Product>> = await httpClient.get(
    `/api/product/${productId}`
  );
  return response.data.data;
}

/**
 * Create new product
 * @param product - Product data without id, createdAt, and updatedAt
 * @returns Promise resolving to created product object
 * @throws {Error} When product creation fails due to validation or network issues
 * @example
 * ```typescript
 * const newProduct = await createProduct({ 
 *   name: 'New Product', 
 *   price: 99.99, 
 *   category_id: 'cat123' 
 * });
 * ```
 */
export async function createProduct(
  product: CreateProductPayload,
  idempotencyKey?: string,
): Promise<Product> {
  const response: AxiosResponse<ApiResponse<Product>> = await httpClient.post('/api/product', product, {
    __noRetry: true,
    ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
  });
  return response.data.data;
}

/**
 * Upload one product image and get back its public URL.
 *
 * Sent as a base64 data URL rather than multipart — that is the transport the
 * backend already uses for attachments, and it needs no extra dependency. One
 * image per call: the request body limit is 35mb, which a batch of five would
 * sit right on top of once base64 inflates them.
 *
 * The returned URL is what belongs in `images[]` / `image_url` on create or
 * update; it is not attached to any product until you send it.
 *
 * @param dataUrl - `data:image/jpeg;base64,...`
 * @returns Promise resolving to the absolute public URL of the stored image
 */
export async function uploadProductImage(dataUrl: string): Promise<string> {
  const response: AxiosResponse<ApiResponse<{ url: string }>> = await httpClient.post(
    '/api/product/images',
    { image: dataUrl },
    { __noRetry: true },
  );
  return response.data.data.url;
}

/**
 * Update existing product
 * @param productId - ID of product to update
 * @param product - Partial product data with fields to update
 * @returns Promise resolving to updated product object
 * @throws {Error} When product update fails due to invalid ID or permissions
 * @example
 * ```typescript
 * const updated = await updateProduct('prod123', { price: 149.99 });
 * ```
 */
export async function updateProduct(
  productId: string,
  product: UpdateProductPayload
): Promise<Product> {
  const response: AxiosResponse<ApiResponse<Product>> = await httpClient.patch(
    `/api/product/${productId}`,
    product,
    { __noRetry: true },
  );
  return response.data.data;
}

/**
 * Delete product by ID
 * @param productId - ID of product to delete
 * @returns Promise that resolves when deletion completes
 * @throws {Error} When product deletion fails due to invalid ID or permissions
 * @example
 * ```typescript
 * await deleteProduct('prod123');
 * // Product deleted successfully
 * ```
 */
export async function deleteProduct(productId: string): Promise<void> {
  await httpClient.delete(`/api/product/${productId}`);
}

/**
 * B2 (Batch 3 §6B): read the AUTHORITATIVE relational variant rows for a
 * product — ALL rows (active + inactive) — from `GET /api/product/:id/variants`
 * (evidence 05 §6). The Products editor uses this instead of
 * `product.product_variants` (which `getProduct` returns ACTIVE-only) so that
 * deactivated rows stay visible and can be re-activated rather than silently
 * dropped. Tenant scoping is enforced server-side; a non-member/foreign id
 * surfaces as 403/404 through the shared error path.
 */
export async function getProductVariants(productId: string): Promise<ProductVariantListResult> {
  const response: AxiosResponse<ApiResponse<ProductVariantListResult>> = await httpClient.get(
    `/api/product/${productId}/variants`,
  );
  return response.data.data;
}

/**
 * B2: authoritative full-set sync of a product's variant rows via
 * `PUT /api/product/:id/variants` (evidence 05 §6). Items with `id` patch,
 * without `id` create; existing ACTIVE rows absent from the set deactivate
 * (never hard-delete — order_items RESTRICT). Returns the final set plus the
 * stock-coherence result (`product_quantity`/`stock_synced`) the editor
 * refetches against. `__noRetry` prevents a duplicated mutation on flake,
 * matching create/update.
 */
export async function syncProductVariants(
  productId: string,
  variants: ProductVariantSyncItem[],
): Promise<ProductVariantsSyncResult> {
  const response: AxiosResponse<ApiResponse<ProductVariantsSyncResult>> = await httpClient.put(
    `/api/product/${productId}/variants`,
    { variants },
    { __noRetry: true },
  );
  return response.data.data;
}

/**
 * Extract products from uploaded file using AI
 * @param payload - Upload payload containing file and format information
 * @returns Promise resolving to extracted product data with validation results
 * @throws {Error} When file extraction fails due to invalid format or processing errors
 * @example
 * ```typescript
 * const result = await extractProductsFromUpload({ 
 *   file: csvFile, 
 *   format: 'csv' 
 * });
 * console.log('Extracted products:', result.products.length);
 * ```
 */
export async function extractProductsFromUpload(
  payload: ProductUploadPayload,
  signal?: AbortSignal,
): Promise<ProductExtractResult> {
  const response: AxiosResponse<ApiResponse<ProductExtractResult>> = await httpClient.post(
    '/api/product/ai-extract',
    payload,
    { __noRetry: true, ...(signal ? { signal } : {}) },
  );
  return response.data.data;
}

/**
 * Phase-1 C2: bounded stock-exception counts
 * (`GET /api/product/stock-exceptions`, D2 predicate).
 *
 * Single server-side definition — scope `shop_id, is_active, track_quantity`;
 * effective quantity = Σ ACTIVE variant quantities when variants exist, else
 * the parent quantity; out ≤ 0; low 0 < q ≤ low_stock_threshold;
 * exceptions = out + low. The Products page seeds `?stock=exceptions` with
 * the same rule, so the badge count and the filtered list can't drift.
 *
 * Fails like every other domain call (throws on transport/HTTP error).
 * Callers treat rejection as "source unavailable" — no badge/zero, per D10.
 */
export async function getStockExceptions(signal?: AbortSignal): Promise<StockExceptions> {
  const response: AxiosResponse<ApiResponse<StockExceptions>> = await httpClient.get(
    '/api/product/stock-exceptions',
    signal ? { signal } : undefined,
  );
  return response.data.data;
}

export async function getProductOverview(signal?: AbortSignal): Promise<ProductOverview> {
  const response: AxiosResponse<ApiResponse<ProductOverview>> = await httpClient.get(
    '/api/product/overview',
    signal ? { signal } : undefined,
  );
  return response.data.data;
}

/**
 * Get all product categories
 * @returns Promise resolving to array of categories
 * @throws {Error} When category retrieval fails
 * @example
 * ```typescript
 * const categories = await getCategories();
 * console.log('Available categories:', categories.length);
 * ```
 */
export async function getCategories(options?: { include?: 'product_count'; include_inactive?: boolean }): Promise<Category[]> {
  const response: AxiosResponse<ApiResponse<Category[]>> = options
    ? await httpClient.get('/api/category', { params: options })
    : await httpClient.get('/api/category');
  return response.data.data;
}

/**
 * Get single category by ID
 * @param categoryId - Unique identifier of category to retrieve
 * @returns Promise resolving to category object
 * @throws {Error} When category not found or retrieval fails
 * @example
 * ```typescript
 * const category = await getCategory('cat123');
 * console.log(category.name);
 * ```
 */
export async function getCategory(categoryId: string): Promise<Category> {
  const response: AxiosResponse<ApiResponse<Category>> = await httpClient.get(
    `/api/category/${categoryId}`
  );
  return response.data.data;
}

/**
 * Create new product category
 * @param category - Category data without id, createdAt, and updatedAt
 * @returns Promise resolving to created category object
 * @throws {Error} When category creation fails due to validation or network issues
 * @example
 * ```typescript
 * const newCategory = await createCategory({ 
 *   name: 'Electronics', 
 *   description: 'Electronic devices' 
 * });
 * ```
 */
export async function createCategory(
  category: Omit<Category, 'id' | 'created_at' | 'updated_at'>
): Promise<Category> {
  const response: AxiosResponse<ApiResponse<Category>> = await httpClient.post('/api/category', category);
  return response.data.data;
}

/**
 * Update existing category
 * @param categoryId - ID of category to update
 * @param category - Partial category data with fields to update
 * @returns Promise resolving to updated category object
 * @throws {Error} When category update fails due to invalid ID or permissions
 * @example
 * ```typescript
 * const updated = await updateCategory('cat123', { name: 'Updated Name' });
 * ```
 */
export async function updateCategory(
  categoryId: string,
  category: Partial<Category>
): Promise<Category> {
  const response: AxiosResponse<ApiResponse<Category>> = await httpClient.patch(
    `/api/category/${categoryId}`,
    category
  );
  return response.data.data;
}

/**
 * Delete category by ID
 * @param categoryId - ID of category to delete
 * @returns Promise that resolves when deletion completes
 * @throws {Error} When category deletion fails due to invalid ID or permissions
 * @example
 * ```typescript
 * await deleteCategory('cat123');
 * // Category deleted successfully
 * ```
 */
export async function deleteCategory(categoryId: string): Promise<void> {
  await httpClient.delete(`/api/category/${categoryId}`);
}

/**
 * Get subcategory details including parent category
 * @param categoryId - ID of parent category
 * @param subcategoryId - ID of subcategory to retrieve
 * @returns Promise resolving to subcategory object with parent data
 * @throws {Error} When subcategory retrieval fails
 * @example
 * ```typescript
 * const subcategory = await getSubcategoryDetails('cat123', 'sub456');
 * console.log('Subcategory:', subcategory.name);
 * ```
 */
export async function getSubcategoryDetails(
  categoryId: string,
  subcategoryId: string
): Promise<Category> {
  const response: AxiosResponse<ApiResponse<Category>> = await httpClient.get(
    `/api/category/${categoryId}/subcategory/${subcategoryId}`
  );
  return response.data.data;
}


