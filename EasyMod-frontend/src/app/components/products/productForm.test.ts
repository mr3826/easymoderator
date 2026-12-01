import { describe, expect, it } from 'vitest';
import type { Product } from '@/api/types/product';
import {
  descriptiveVariantLabels,
  emptyVariantRow,
  hasVariantErrors,
  normalizeProduct,
  normalizedAliases,
  toCreatePayload,
  toPatch,
  toVariantSyncItems,
  validateProductDraft,
  validateVariantRows,
  variantRowFromProduct,
  variantRowsSignature,
} from './productForm';

const product = (overrides: Partial<Product> = {}): Product => ({
  id: 'product-1',
  name: 'Kurta',
  sku: 'K-1',
  price: 1200,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...overrides,
});

describe('product form contract', () => {
  it('normalizes the primary image and legacy variant adjustment name', () => {
    const draft = normalizeProduct(product({
      image_url: 'https://cdn.example/primary.jpg',
      variants: [{ name: 'Size', options: ['M', 'L'], price_adjustment: 25, sku: 'SIZE' }],
    }));

    expect(draft.images).toEqual(['https://cdn.example/primary.jpg']);
    expect(normalizeProduct(product({
      images: ['https://cdn.example/secondary.jpg', 'https://cdn.example/primary.jpg'],
      image_url: 'https://cdn.example/primary.jpg',
    })).images).toEqual(['https://cdn.example/primary.jpg', 'https://cdn.example/secondary.jpg']);
    expect(draft.variants).toEqual([{ name: 'Size', options: ['M', 'L'], priceAdjustment: 25, sku: 'SIZE' }]);
    expect(normalizeProduct(product({ variants: ['legacy value'] })).variants).toEqual(['legacy value']);
  });

  it('serializes create values with explicit cleared scalars and arrays', () => {
    const draft = normalizeProduct(null);
    draft.name = ' New item ';
    draft.price = '100';

    expect(toCreatePayload(draft)).toEqual({
      name: 'New item',
      name_bn: null,
      aliases: [],
      price: 100,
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
    });
  });

  it('normalizes name_bn and aliases through the same trim/dedup rules the server applies (PE-12a)', () => {
    const draft = normalizeProduct(product({ name_bn: '  সুতি শাড়ি  ', aliases: [' শাড়ি ', 'শাড়ি', 'Shari', 'SHARI', 'saree'] }));
    expect(draft.name_bn).toBe('  সুতি শাড়ি  ');
    expect(draft.aliases).toEqual([' শাড়ি ', 'শাড়ি', 'Shari', 'SHARI', 'saree']);

    expect(normalizedAliases(draft.aliases)).toEqual(['শাড়ি', 'Shari', 'saree']);

    const payload = toCreatePayload(draft);
    expect(payload.name_bn).toBe('সুতি শাড়ি');
    expect(payload.aliases).toEqual(['শাড়ি', 'Shari', 'saree']);
  });

  it('ignores non-string alias rows from legacy JSON payloads', () => {
    const draft = normalizeProduct(product({ aliases: ['ok', 42, null, ''] as unknown as string[] }));
    expect(draft.aliases).toEqual(['ok', '']);
    expect(normalizedAliases(draft.aliases)).toEqual(['ok']);
  });

  it('patches only dirty fields and sends explicit clears without hidden controls', () => {
    const draft = normalizeProduct(product());
    draft.description = '';
    draft.category_id = '';
    draft.tags = [];
    draft.variants = [];
    draft.images = [];

    expect(toPatch(draft, ['description', 'category_id', 'tags', 'variants', 'images'])).toEqual({
      description: null,
      category_id: null,
      tags: [],
      variants: [],
      images: [],
      image_url: null,
    });
  });

  it('patches name_bn and aliases only when dirty, normalizing aliases', () => {
    const draft = normalizeProduct(product({ name_bn: 'শাড়ি', aliases: ['Shari'] }));
    expect(toPatch(draft, [])).toEqual({});

    draft.name_bn = 'পাঞ্জাবি';
    draft.aliases = [' PANJABI ', 'panjabi', 'পাঞ্জাবি'];
    expect(toPatch(draft, ['name_bn', 'aliases'])).toEqual({
      name_bn: 'পাঞ্জাবি',
      aliases: ['PANJABI', 'পাঞ্জাবি'],
    });

    draft.name_bn = '   ';
    expect(toPatch(draft, ['name_bn'])).toEqual({ name_bn: null });
  });

  it('validates only required price and name plus entered numeric values', () => {
    const draft = normalizeProduct(null);
    draft.track_quantity = true;
    draft.quantity = '-1';
    draft.low_stock_threshold = '1.5';
    draft.weight = '0';

    expect(validateProductDraft(draft)).toEqual({
      name: 'products.form.errors.nameRequired',
      price: 'products.form.errors.priceInvalid',
      quantity: 'products.form.errors.quantityInvalid',
      low_stock_threshold: 'products.form.errors.thresholdInvalid',
      weight: 'products.form.errors.weightInvalid',
    });
  });

  it('validates variant group names when option groups are present', () => {
    const draft = normalizeProduct(null);
    draft.variants = [{ name: ' ', options: [], priceAdjustment: 0, sku: '' }];

    expect(validateProductDraft(draft).variants).toBe('products.form.errors.variantNameRequired');
    draft.variants = [{ name: 'Size', options: ['S'], priceAdjustment: 0, sku: '' }];
    expect(validateProductDraft(draft).variants).toBeUndefined();
  });
});

const variantRow = (over: Partial<ReturnType<typeof emptyVariantRow>> = {}) => ({
  ...emptyVariantRow(),
  option_name: 'Size',
  option_value: 'M',
  quantity: '4',
  ...over,
});

describe('authoritative variant editor (B2 §6B)', () => {
  it('maps a server DECIMAL row into editor text, treating NULL price as blank', () => {
    const draft = variantRowFromProduct({
      id: 'v1', product_id: 'p1', option_name: 'Size', option_value: 'M',
      sku: null, price: '750.00', compare_at_price: null, quantity: 3, is_active: false,
    });
    expect(draft).toMatchObject({ key: 'v1', id: 'v1', price: '750', compare_at_price: '', sku: '', quantity: '3', is_active: false });
  });

  it('treats an untouched re-save as clean and whitespace/format churn as equal', () => {
    const loaded = variantRowFromProduct({ id: 'v1', product_id: 'p1', option_name: 'Size', option_value: 'M', sku: null, price: null, compare_at_price: null, quantity: 0, is_active: true });
    expect(variantRowsSignature([loaded])).toBe(variantRowsSignature([{ ...loaded, option_value: 'M ', quantity: '', sku: '  ' }]));
    expect(variantRowsSignature([loaded])).not.toBe(variantRowsSignature([{ ...loaded, quantity: '5' }]));
  });

  it('requires option name/value and enforces the length caps', () => {
    const missing = validateVariantRows([variantRow({ option_name: '  ', option_value: '' })]);
    expect(missing.rows[0].option_name).toBe('products.form.variants.errors.optionNameRequired');
    expect(missing.rows[0].option_value).toBe('products.form.variants.errors.optionValueRequired');
    expect(hasVariantErrors(missing)).toBe(true);

    const long = validateVariantRows([variantRow({ option_value: 'x'.repeat(256) })]);
    expect(long.rows[0].option_value).toBe('products.form.variants.errors.optionValueTooLong');
  });

  it('rejects non-positive, over-cap or over-2-decimal prices but allows blank (inherit)', () => {
    expect(validateVariantRows([variantRow({ price: '10.005' })]).rows[0].price).toBe('products.form.variants.errors.priceInvalid');
    expect(validateVariantRows([variantRow({ price: '0' })]).rows[0].price).toBe('products.form.variants.errors.priceInvalid');
    expect(validateVariantRows([variantRow({ price: '' })]).rows[0].price).toBeUndefined();
    expect(validateVariantRows([variantRow({ price: '99.99' })]).rows[0].price).toBeUndefined();
  });

  it('rejects non-integer and negative quantities', () => {
    expect(validateVariantRows([variantRow({ quantity: '1.5' })]).rows[0].quantity).toBe('products.form.variants.errors.quantityInvalid');
    expect(validateVariantRows([variantRow({ quantity: '-2' })]).rows[0].quantity).toBe('products.form.variants.errors.quantityInvalid');
    expect(validateVariantRows([variantRow({ quantity: '' })]).rows[0].quantity).toBeUndefined();
  });

  it('flags a case-insensitive duplicate combination only among ACTIVE rows', () => {
    const dup = validateVariantRows([variantRow({ option_value: 'M' }), variantRow({ option_value: 'm' })]);
    expect(dup.duplicateOptionIndexes).toEqual(expect.arrayContaining([0, 1]));
    expect(hasVariantErrors(dup)).toBe(true);

    const ok = validateVariantRows([variantRow({ option_value: 'M', is_active: false }), variantRow({ option_value: 'M' })]);
    expect(ok.duplicateOptionIndexes).toHaveLength(0);
    expect(hasVariantErrors(ok)).toBe(false);
  });

  it('flags duplicate SKUs across active and inactive rows and enforces the active cap', () => {
    const sku = validateVariantRows([variantRow({ option_value: 'M', sku: 'A1' }), variantRow({ option_value: 'L', sku: 'a1', is_active: false })]);
    expect(sku.duplicateSkuIndexes).toEqual(expect.arrayContaining([0, 1]));

    const many = Array.from({ length: 51 }, (_, i) => variantRow({ option_value: `v${i}` }));
    expect(validateVariantRows(many).tooManyActive).toBe('products.form.variants.errors.tooManyActive');
  });

  it('builds PUT sync items without attributes and normalizes blanks to NULL', () => {
    const items = toVariantSyncItems([
      variantRow({ id: 'v1', sku: '  ', price: '', quantity: '' }),
      variantRow({ option_value: 'L', price: '80.5', compare_at_price: '100' }),
    ]);
    expect(items[0]).toEqual({ id: 'v1', option_name: 'Size', option_value: 'M', sku: null, price: null, compare_at_price: null, quantity: 0, is_active: true });
    expect(items[1]).not.toHaveProperty('attributes');
    expect(items[1]).not.toHaveProperty('id');
    expect(items[1].price).toBe(80.5);
    expect(items[1].compare_at_price).toBe(100);
  });

  it('renders legacy descriptive blob entries as read-only labels without creating rows', () => {
    expect(descriptiveVariantLabels(['Small', 'Large'])).toEqual(['Small', 'Large']);
    expect(descriptiveVariantLabels([{ name: 'Color', options: ['Blue', 'Red'] }])).toEqual(['Color: Blue, Red']);
    expect(descriptiveVariantLabels([{ name: 'Size' }])).toEqual(['Size']);
  });
});
