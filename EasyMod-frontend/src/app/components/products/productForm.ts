import type {
  Product,
  CreateProductPayload,
  UpdateProductPayload,
  ProductVariant,
  ProductVariantSyncItem,
} from '@/api/types/product';
import { VALIDATION } from '@/app/constants/product';

export interface ProductDraft {
  name: string;
  name_bn: string;
  aliases: string[];
  price: string;
  description: string;
  category_id: string;
  sku: string;
  brand: string;
  tags: string[];
  variants: unknown[];
  track_quantity: boolean;
  quantity: string;
  low_stock_threshold: string;
  weight: string;
  weight_unit: string;
  is_active: boolean;
  images: string[];
}

export type ProductFormField = keyof ProductDraft;
export type ProductFieldError =
  | 'products.form.errors.nameRequired'
  | 'products.form.errors.priceInvalid'
  | 'products.form.errors.quantityInvalid'
  | 'products.form.errors.thresholdInvalid'
  | 'products.form.errors.weightInvalid'
  | 'products.form.errors.variantNameRequired';

export type ProductFieldErrors = Partial<Record<ProductFormField, ProductFieldError>>;

export function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `product-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const PRODUCT_FIELDS: ProductFormField[] = [
  'name',
  'name_bn',
  // 'aliases' is deliberately absent: the caps are enforced at add-time in the
  // chip editor (and authoritatively by the server validator), so a legacy row
  // that predates the write path can never block unrelated edits.
  'price',
  'description',
  'category_id',
  'sku',
  'brand',
  'tags',
  'variants',
  'track_quantity',
  'quantity',
  'low_stock_threshold',
  'weight',
  'weight_unit',
  'is_active',
  'images',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inputValue(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function normalizeVariants(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];

  const normalized: unknown[] = [];
  for (const variant of value) {
    if (typeof variant === 'string') {
      normalized.push(variant);
      continue;
    }
    if (!isRecord(variant)) continue;
    const { price_adjustment: legacyPriceAdjustment, ...group } = variant;
    const adjustment = Number(group.priceAdjustment ?? legacyPriceAdjustment ?? 0);
    normalized.push({
      ...group,
      name: typeof group.name === 'string' ? group.name : '',
      options: Array.isArray(group.options)
        ? group.options.filter((option): option is string => typeof option === 'string' && option.trim().length > 0)
        : [],
      priceAdjustment: Number.isFinite(adjustment) ? adjustment : 0,
      sku: typeof group.sku === 'string' ? group.sku : '',
    });
  }
  return normalized;
}

export function normalizeProduct(product?: Product | null): ProductDraft {
  const storedImages = Array.isArray(product?.images)
    ? product.images.filter((image): image is string => typeof image === 'string' && image.length > 0)
    : [];
  const images = product?.image_url
    ? [product.image_url, ...storedImages.filter((image) => image !== product.image_url)]
    : storedImages;

  return {
    name: product?.name ?? '',
    name_bn: typeof product?.name_bn === 'string' ? product.name_bn : '',
    aliases: Array.isArray(product?.aliases)
      ? product.aliases.filter((alias): alias is string => typeof alias === 'string')
      : [],
    price: inputValue(product?.price),
    description: product?.description ?? '',
    category_id: product?.category_id ?? '',
    sku: product?.sku ?? '',
    brand: product?.brand ?? '',
    tags: Array.isArray(product?.tags) ? product.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    variants: normalizeVariants(product?.variants),
    track_quantity: product?.track_quantity === true,
    quantity: inputValue(product?.quantity),
    low_stock_threshold: inputValue(product?.low_stock_threshold),
    weight: inputValue(product?.weight),
    weight_unit: product?.weight_unit ?? '',
    is_active: product?.is_active ?? product?.status !== 'inactive',
    images: [...images],
  };
}

export function validateProductField(field: ProductFormField, draft: ProductDraft): ProductFieldError | undefined {
  switch (field) {
    case 'name':
      return draft.name.trim() ? undefined : 'products.form.errors.nameRequired';
    case 'price': {
      const price = Number(draft.price);
      return Number.isFinite(price) && price > 0 ? undefined : 'products.form.errors.priceInvalid';
    }
    case 'quantity': {
      if (!draft.track_quantity || !draft.quantity.trim()) return undefined;
      const quantity = Number(draft.quantity);
      return Number.isInteger(quantity) && quantity >= 0 ? undefined : 'products.form.errors.quantityInvalid';
    }
    case 'low_stock_threshold': {
      if (!draft.low_stock_threshold.trim()) return undefined;
      const threshold = Number(draft.low_stock_threshold);
      return Number.isInteger(threshold) && threshold >= 0 ? undefined : 'products.form.errors.thresholdInvalid';
    }
    case 'weight': {
      if (!draft.weight.trim()) return undefined;
      const weight = Number(draft.weight);
      return Number.isFinite(weight) && weight > 0 ? undefined : 'products.form.errors.weightInvalid';
    }
    case 'variants':
      return draft.variants.some((variant) => isRecord(variant)
        && (typeof variant.name !== 'string' || !variant.name.trim()))
        ? 'products.form.errors.variantNameRequired'
        : undefined;
    default:
      return undefined;
  }
}

export function validateProductDraft(draft: ProductDraft): ProductFieldErrors {
  const errors: ProductFieldErrors = {};
  for (const field of PRODUCT_FIELDS) {
    const error = validateProductField(field, draft);
    if (error) errors[field] = error;
  }
  return errors;
}

function nullableNumber(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nullableInteger(value: string): number | null {
  const parsed = nullableNumber(value);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

function normalizedTags(tags: string[]): string[] {
  return tags.map((tag) => tag.trim()).filter(Boolean);
}

/**
 * Mirrors the server alias normalization (PE-12a): trim, drop blanks, and
 * dedupe case-insensitively keeping the first spelling. The count/length caps
 * are enforced by validateProductField so the merchant sees an inline error
 * instead of a surprise 400 from the API.
 */
export function normalizedAliases(aliases: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const alias of aliases) {
    const trimmed = alias.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizedImages(images: string[]): string[] {
  return images.filter((image) => typeof image === 'string' && image.length > 0);
}

export function toCreatePayload(draft: ProductDraft): CreateProductPayload {
  const images = normalizedImages(draft.images);
  const payload: CreateProductPayload = {
    name: draft.name.trim(),
    name_bn: draft.name_bn.trim() || null,
    aliases: normalizedAliases(draft.aliases),
    price: nullableNumber(draft.price) ?? 0,
    description: draft.description.trim() || null,
    category_id: draft.category_id || null,
    sku: draft.sku.trim() || null,
    brand: draft.brand.trim() || null,
    tags: normalizedTags(draft.tags),
    track_quantity: draft.track_quantity,
    quantity: draft.track_quantity ? nullableInteger(draft.quantity) ?? 0 : 0,
    low_stock_threshold: nullableInteger(draft.low_stock_threshold),
    weight: nullableNumber(draft.weight),
    weight_unit: draft.weight.trim() ? draft.weight_unit || null : null,
    is_active: draft.is_active,
    images,
    image_url: images[0] ?? null,
  };

  const variants = normalizeVariants(draft.variants);
  if (variants.length > 0) payload.variants = variants;
  return payload;
}

export function toPatch(
  draft: ProductDraft,
  dirtyFields: ReadonlySet<ProductFormField> | readonly ProductFormField[],
): UpdateProductPayload {
  const dirty = dirtyFields instanceof Set ? dirtyFields : new Set(dirtyFields);
  const payload: UpdateProductPayload = {};

  if (dirty.has('name')) payload.name = draft.name.trim();
  if (dirty.has('name_bn')) payload.name_bn = draft.name_bn.trim() || null;
  if (dirty.has('aliases')) payload.aliases = normalizedAliases(draft.aliases);
  if (dirty.has('price')) payload.price = nullableNumber(draft.price) ?? 0;
  if (dirty.has('description')) payload.description = draft.description.trim() || null;
  if (dirty.has('category_id')) payload.category_id = draft.category_id || null;
  if (dirty.has('sku')) payload.sku = draft.sku.trim() || null;
  if (dirty.has('brand')) payload.brand = draft.brand.trim() || null;
  if (dirty.has('tags')) payload.tags = normalizedTags(draft.tags);
  if (dirty.has('variants')) payload.variants = normalizeVariants(draft.variants);
  if (dirty.has('track_quantity')) payload.track_quantity = draft.track_quantity;
  if (dirty.has('quantity')) payload.quantity = nullableInteger(draft.quantity) ?? 0;
  if (dirty.has('low_stock_threshold')) payload.low_stock_threshold = nullableInteger(draft.low_stock_threshold);
  if (dirty.has('weight')) payload.weight = nullableNumber(draft.weight);
  if (dirty.has('weight_unit')) payload.weight_unit = draft.weight.trim() ? draft.weight_unit || null : null;
  if (dirty.has('is_active')) payload.is_active = draft.is_active;
  if (dirty.has('images')) {
    const images = normalizedImages(draft.images);
    payload.images = images;
    payload.image_url = images[0] ?? null;
  }

  return payload;
}

// ═══════════════════════════════════════════════════════════════════════════
// B2 — Authoritative variant editor (amendment §6B / founder directives §4–§5).
//
// A concrete sellable COMBINATION is exactly ONE relational product_variants
// row (evidence 05 §5): the (option_name, option_value) pair plus per-variant
// sku/price/compare_at_price/quantity/is_active. The editor never generates a
// cartesian product of option DEFINITIONS (that would manufacture inventory
// the merchant does not sell), and never auto-converts an ambiguous legacy
// JSON blob into rows — it shows the relational truth and edits that (founder
// §5). Fields mirror B1's writable columns; `attributes` is intentionally
// OMITTED from every sync payload so an existing variant image survives a
// scalar-only edit and the B1 image tenant guard is never re-triggered (the
// orphan-sweep caveat, evidence 05 §5.5).
// ═══════════════════════════════════════════════════════════════════════════

export interface VariantRowDraft {
  /** Stable React key: the row id when known, else a client-generated id. */
  key: string;
  /** Present → existing row (PATCH in place); absent → new row (CREATE). */
  id?: string;
  option_name: string;
  option_value: string;
  sku: string;
  /** '' → null on the wire = INHERIT the product price (evidence 05 §5.6). */
  price: string;
  /** '' → null on the wire. */
  compare_at_price: string;
  quantity: string;
  is_active: boolean;
}

/** UI error keys for one variant row's fields (mirrors B1 validator caps). */
export type VariantRowFieldErrors = Partial<{
  option_name: 'products.form.variants.errors.optionNameRequired' | 'products.form.variants.errors.optionNameTooLong';
  option_value: 'products.form.variants.errors.optionValueRequired' | 'products.form.variants.errors.optionValueTooLong';
  sku: 'products.form.variants.errors.skuTooLong';
  price: 'products.form.variants.errors.priceInvalid';
  compare_at_price: 'products.form.variants.errors.compareInvalid';
  quantity: 'products.form.variants.errors.quantityInvalid';
}>;

export interface VariantValidation {
  rows: VariantRowFieldErrors[];
  /** Row indexes that collide on (option_name, option_value) among ACTIVE rows. */
  duplicateOptionIndexes: number[];
  /** Row indexes that share a non-empty SKU (across active AND inactive). */
  duplicateSkuIndexes: number[];
  /** Set when more than MAX_VARIANTS_ACTIVE rows are flagged for sale. */
  tooManyActive?: 'products.form.variants.errors.tooManyActive';
}

let variantRowSeed = 0;
export function newVariantRowKey(): string {
  variantRowSeed += 1;
  return `new-variant-${Date.now().toString(36)}-${variantRowSeed}`;
}

export function emptyVariantRow(): VariantRowDraft {
  return {
    key: newVariantRowKey(),
    option_name: '',
    option_value: '',
    sku: '',
    price: '',
    compare_at_price: '',
    quantity: '0',
    is_active: true,
  };
}

// DECIMAL columns arrive from Postgres as strings ("750.00"); collapse to plain
// numeric text for a <input type="number">, and keep NULL as '' (inherit).
function moneyInput(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed) : '';
}

export function variantRowFromProduct(variant: ProductVariant): VariantRowDraft {
  return {
    key: String(variant.id),
    id: String(variant.id),
    option_name: typeof variant.option_name === 'string' ? variant.option_name : '',
    option_value: typeof variant.option_value === 'string' ? variant.option_value : '',
    sku: typeof variant.sku === 'string' ? variant.sku : '',
    price: moneyInput(variant.price),
    compare_at_price: moneyInput(variant.compare_at_price),
    quantity: Number.isFinite(Number(variant.quantity)) ? String(Number(variant.quantity)) : '0',
    is_active: variant.is_active !== false,
  };
}

export function variantRowsFromProduct(variants: ProductVariant[] | undefined | null): VariantRowDraft[] {
  if (!Array.isArray(variants)) return [];
  return variants.map(variantRowFromProduct);
}

/**
 * Normalised signature for dirty detection: trims text, collapses blank money
 * to '' and blank quantity to '0', so a re-save of an untouched row is a no-op
 * and whitespace/format churn never marks the editor dirty.
 */
export function variantRowsSignature(rows: VariantRowDraft[]): string {
  return JSON.stringify(rows.map((row) => [
    row.id ?? null,
    row.option_name.trim(),
    row.option_value.trim(),
    row.sku.trim(),
    row.price.trim(),
    row.compare_at_price.trim(),
    row.quantity.trim() || '0',
    row.is_active !== false,
  ]));
}

// B1 mirrors DECIMAL(10,2) rounding at the boundary instead of silently
// truncating; replicate the same ≤2-decimal rejection client-side.
function hasExtraDecimals(value: number): boolean {
  const scaled = Math.abs(value) * 100;
  return Math.abs(scaled - Math.round(scaled)) > 1e-6;
}

function validateMoney(value: string): boolean | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined; // blank = inherit / unset, always valid
  const parsed = Number(trimmed);
  const invalid =
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > VALIDATION.MAX_VARIANT_PRICE ||
    hasExtraDecimals(parsed);
  return invalid;
}

export function validateVariantRows(rows: VariantRowDraft[]): VariantValidation {
  const result: VariantValidation = {
    rows: rows.map(() => ({})),
    duplicateOptionIndexes: [],
    duplicateSkuIndexes: [],
  };

  const optionOwners = new Map<string, number>();
  const skuOwners = new Map<string, number>();

  rows.forEach((row, index) => {
    const errors = result.rows[index];
    const name = row.option_name.trim();
    const value = row.option_value.trim();
    const sku = row.sku.trim();
    const isActive = row.is_active !== false;

    if (!name) errors.option_name = 'products.form.variants.errors.optionNameRequired';
    else if (name.length > VALIDATION.MAX_VARIANT_OPTION_NAME) errors.option_name = 'products.form.variants.errors.optionNameTooLong';

    if (!value) errors.option_value = 'products.form.variants.errors.optionValueRequired';
    else if (value.length > VALIDATION.MAX_VARIANT_OPTION_VALUE) errors.option_value = 'products.form.variants.errors.optionValueTooLong';

    if (sku && sku.length > VALIDATION.MAX_VARIANT_SKU) errors.sku = 'products.form.variants.errors.skuTooLong';

    if (validateMoney(row.price)) errors.price = 'products.form.variants.errors.priceInvalid';
    if (validateMoney(row.compare_at_price)) errors.compare_at_price = 'products.form.variants.errors.compareInvalid';

    const qty = row.quantity.trim();
    if (qty) {
      const parsed = Number(qty);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > VALIDATION.MAX_VARIANT_QUANTITY) {
        errors.quantity = 'products.form.variants.errors.quantityInvalid';
      }
    }

    // Option identity is unique among ACTIVE rows only (a deactivated row keeps
    // its combination for history; re-activating a clash is caught when both
    // are active — mirroring evidence 05 §5.3 / B1 duplicate test).
    if (isActive && name && value) {
      const key = `${name.toLowerCase()}|${value.toLowerCase()}`;
      const owner = optionOwners.get(key);
      if (owner !== undefined) result.duplicateOptionIndexes.push(owner, index);
      else optionOwners.set(key, index);
    }
    // SKU uniqueness spans ALL rows — the partial unique index excludes only
    // NULL, so an inactive row still holds its SKU (evidence 05 §1).
    if (sku) {
      const key = sku.toLowerCase();
      const owner = skuOwners.get(key);
      if (owner !== undefined) result.duplicateSkuIndexes.push(owner, index);
      else skuOwners.set(key, index);
    }
  });

  const activeCount = rows.filter((row) => row.is_active !== false).length;
  if (activeCount > VALIDATION.MAX_VARIANTS_ACTIVE) result.tooManyActive = 'products.form.variants.errors.tooManyActive';

  return result;
}

export function hasVariantErrors(validation: VariantValidation): boolean {
  return (
    validation.rows.some((row) => Object.keys(row).length > 0) ||
    Boolean(validation.tooManyActive) ||
    validation.duplicateOptionIndexes.length > 0 ||
    validation.duplicateSkuIndexes.length > 0
  );
}

/** Build the `PUT /:id/variants` payload — attributes deliberately excluded. */
export function toVariantSyncItems(rows: VariantRowDraft[]): ProductVariantSyncItem[] {
  return rows.map((row) => {
    const item: ProductVariantSyncItem = {
      option_name: row.option_name.trim(),
      option_value: row.option_value.trim(),
      sku: row.sku.trim() || null,
      price: row.price.trim() ? Number(row.price) : null,
      compare_at_price: row.compare_at_price.trim() ? Number(row.compare_at_price) : null,
      quantity: row.quantity.trim() ? Number(row.quantity) : 0,
      is_active: row.is_active !== false,
    };
    if (row.id) item.id = row.id;
    return item;
  });
}

/** Map a B1 409 code to a localized list-level message key. */
export const VARIANT_SYNC_ERROR_KEYS: Record<string, string> = {
  PRODUCT_VARIANT_LIMIT: 'products.form.variants.errors.tooManyActive',
  PRODUCT_VARIANT_DUPLICATE_OPTION: 'products.form.variants.errors.duplicateOption',
  PRODUCT_VARIANT_SKU_CONFLICT: 'products.form.variants.errors.duplicateSku',
};

/**
 * Read-only labels for the LEGACY descriptive blob (never converted into rows).
 * Strings render as-is; option groups collapse to "Name: opt, opt". Used so an
 * ambiguous-legacy product still shows its descriptive options as truth while
 * the authoritative relational set is edited separately.
 */
export function descriptiveVariantLabels(variants: unknown[]): string[] {
  const labels: string[] = [];
  for (const variant of variants) {
    if (typeof variant === 'string') {
      const label = variant.trim();
      if (label) labels.push(label);
      continue;
    }
    if (!isRecord(variant)) continue;
    const name = typeof variant.name === 'string' ? variant.name.trim() : '';
    const options = Array.isArray(variant.options)
      ? variant.options.filter((option): option is string => typeof option === 'string' && option.trim().length > 0)
      : [];
    if (name) labels.push(options.length ? `${name}: ${options.join(', ')}` : name);
    else if (options.length) labels.push(options.join(', '));
  }
  return labels;
}
