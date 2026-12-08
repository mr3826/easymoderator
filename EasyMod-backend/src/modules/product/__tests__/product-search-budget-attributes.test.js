'use strict';

/**
 * PE-02 (Batch 1a): budget bounds and merchant-attribute containment through
 * the AI retrieval SQL builder.
 *
 * Reuses the harness style of product-search-retrieval-failure.test.js: the DB
 * is a jest mock, and the contract under test is (a) the shipped SQL carries
 * the new NULL/'{}'-gated clauses, and (b) values reach Postgres only as
 * sanitized replacements — never inside the SQL text. The real-Postgres proof
 * that out-of-range rows are excluded is scripts/retrieval-eval/run-eval.js
 * (--budget-slice), which runs this exact SQL against the shipped engine.
 *
 * searchForOrder keeps its no-fallback contract (A2 §6) — pinned here again
 * with constraints present, because that is the new way it could regress.
 */

process.env.NODE_ENV = 'test';

jest.mock('src/utils/database/database-setup', () => ({
    sequelize: { query: jest.fn() },
}));

const { sequelize } = require('src/utils/database/database-setup');
const { searchByAttributes, searchForOrder } = require('src/modules/product/product-search.service');

const lastQuery = () => sequelize.query.mock.calls[sequelize.query.mock.calls.length - 1];

const sareeRow = (over = {}) => ({
    id: 'p-1',
    shop_id: 'shop-a',
    name: 'Tangail Cotton Saree',
    price: '800.00',
    quantity: 5,
    track_quantity: false,
    in_stock: true,
    is_active: true,
    variants: [],
    images: [],
    ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    sequelize.query.mockResolvedValue([]);
});

describe('budget bounds are parameterized, never interpolated', () => {
    test('numeric and comma-grouped string bounds flow into replacements', async () => {
        await searchByAttributes({ shopId: 'shop-a', query: 'saree', minPrice: 500, maxPrice: '1,200' });
        const [sql, options] = lastQuery();
        expect(options.replacements.minPrice).toBe(500);
        expect(options.replacements.maxPrice).toBe(1200);
        expect(sql).not.toContain('500');
        expect(sql).not.toContain('1200');
    });

    test('the price gates are ANDed after the identity OR-block', async () => {
        await searchByAttributes({ shopId: 'shop-a', query: 'saree', maxPrice: 1000 });
        const [sql] = lastQuery();
        const whereBlock = sql.slice(sql.indexOf('WHERE'), sql.indexOf('ORDER BY relevance'));
        expect(whereBlock).toContain('AND (:minPrice IS NULL OR p.price >= :minPrice)');
        expect(whereBlock).toContain('AND (:maxPrice IS NULL OR p.price <= :maxPrice)');
        // The OR identity block must still close BEFORE the price gates.
        expect(whereBlock.indexOf(')') < whereBlock.indexOf('AND (:minPrice')).toBe(true);
    });

    test('absent bounds are the inert NULL gate — identical to pre-PE-02 behaviour', async () => {
        await searchByAttributes({ shopId: 'shop-a', query: 'saree' });
        const [, options] = lastQuery();
        expect(options.replacements.minPrice).toBeNull();
        expect(options.replacements.maxPrice).toBeNull();
    });

    test('garbage bounds sanitize to null (fail-open), never to a bound', async () => {
        await searchByAttributes({ shopId: 'shop-a', query: 'saree', minPrice: 'abc', maxPrice: -5 });
        let [, options] = lastQuery();
        expect(options.replacements.minPrice).toBeNull();
        expect(options.replacements.maxPrice).toBeNull();

        await searchByAttributes({ shopId: 'shop-a', query: 'saree', minPrice: Infinity, maxPrice: NaN });
        [, options] = lastQuery();
        expect(options.replacements.minPrice).toBeNull();
        expect(options.replacements.maxPrice).toBeNull();
    });

    test('a budget-only message with no identity terms still cannot dump the catalogue unfiltered', async () => {
        // tsQuery empty ('?' survives no token) → fallbackSearch path. The
        // fallback dump must still honour the stated budget (PE-02 FP fix).
        await searchByAttributes({ shopId: 'shop-a', query: '?', maxPrice: 900 });
        const [sql, options] = lastQuery();
        expect(sql).toContain('ORDER BY p.quantity DESC, p.created_at DESC'); // fallback SQL
        expect(sql).toContain('AND (:maxPrice IS NULL OR p.price <= :maxPrice)');
        expect(options.replacements.maxPrice).toBe(900);
    });
});

describe('merchant-attribute containment (ai_attributes JSON)', () => {
    test('attributes flow in as a sanitized JSON replacement used by a gated @> clause', async () => {
        await searchByAttributes({ shopId: 'shop-a', query: 'saree', attributes: { style: 'Handloom' } });
        const [sql, options] = lastQuery();
        expect(options.replacements.attributesJson).toBe('{"style":"handloom"}');
        expect(sql).toContain("@> CAST(:attributesJson AS jsonb)");
        expect(sql).toContain(":attributesJson != '{}'");
        expect(sql).not.toContain('handloom');
    });

    test('the relevance CASE gives attribute containment +1, gated on the sentinel', async () => {
        await searchByAttributes({ shopId: 'shop-a', query: 'saree', attributes: { style: 'formal' } });
        const [sql] = lastQuery();
        const relevanceBlock = sql.slice(sql.indexOf('-- relevance score'), sql.indexOf('FROM products p'));
        expect(relevanceBlock).toContain("CASE WHEN :attributesJson != '{}'");
        expect(relevanceBlock).toContain('THEN 1 ELSE 0 END');
    });

    test('absent, empty, array or untrusted attributes collapse to the inert {} sentinel', async () => {
        for (const attributes of [undefined, null, {}, [], ['silk'], { style: 42 }, { 'bad"key{': 'x' }, { style: '   ' }]) {
            await searchByAttributes({ shopId: 'shop-a', query: 'saree', attributes });
            expect(lastQuery()[1].replacements.attributesJson).toBe('{}');
        }
    });

    test('formatProduct keeps parsing ai_attributes per row (:364 contract)', async () => {
        sequelize.query.mockResolvedValueOnce([sareeRow({ ai_attributes: '{"style":"handloom"}' })]);
        const [product] = await searchByAttributes({ shopId: 'shop-a', query: 'saree' });
        expect(product.ai_attributes).toEqual({ style: 'handloom' });
    });
});

describe('searchForOrder keeps its no-fallback contract with constraints', () => {
    test('bounds flow into the filtered query; no fallback is ever used', async () => {
        sequelize.query.mockResolvedValueOnce([sareeRow()]);
        const { products, wasFallback } = await searchForOrder({
            shopId: 'shop-a', query: 'saree under 1000', minPrice: null, maxPrice: 1000,
        });
        expect(wasFallback).toBe(false);
        expect(products).toHaveLength(1);
        const [sql, options] = lastQuery();
        expect(options.replacements.maxPrice).toBe(1000);
        expect(sql).toContain('ORDER BY relevance'); // main filtered SQL, not the fallback dump
    });

    test('an unidentifiable message with a budget is still the empty no-fallback result', async () => {
        const result = await searchForOrder({ shopId: 'shop-a', query: '', minPrice: 500 });
        expect(result).toEqual({ products: [], wasFallback: true });
        expect(sequelize.query).not.toHaveBeenCalled();
    });

    test('a DB error yields an empty list, never a fallback dump', async () => {
        sequelize.query.mockRejectedValueOnce(new Error('catalog unavailable'));
        const result = await searchForOrder({ shopId: 'shop-a', query: 'saree', maxPrice: 1000 });
        expect(result).toEqual({ products: [], wasFallback: false });
    });
});

/**
 * WS-A3 (2026-12-08) — retrieval-side tokenization of the hyphenated Bangla
 * connective. "হুডি-র XL" must reach Postgres as an OR tsquery whose noun word
 * is the bare stem "হুডি", not the fused "হুডির". buildSearchQuery used to DELETE
 * the hyphen ("[^...]" → ''), turning "হুডি-র" into "হুডির" — a lexeme no catalog
 * row indexes — so searchForOrder found nothing for a product the shop sells.
 * The fix replaces punctuation with a space so the connective splits off and
 * sanitizeTsQuery's length gate drops the lone "র", leaving "হুডি | xl".
 *
 * These assert the SHIPPED replacement values (tsQuerySafe is what the SQL binds
 * for to_tsquery), reusing the file's database-setup mock — no Postgres needed.
 */
describe('WS-A3 — hyphenated Bangla connective tokenizes to the bare stem', () => {
    const tsSafe = async (query) => {
        sequelize.query.mockResolvedValueOnce([]);
        await searchByAttributes({ shopId: 'shop-a', query });
        const [, options] = lastQuery();
        return options.replacements.tsQuerySafe;
    };

    test('"হুডি-র XL" becomes "হুডি | xl", never the fused "হুডির"', async () => {
        const safe = await tsSafe('হুডি-র XL');
        expect(safe).toBe('হুডি | xl');
        expect(safe).not.toContain('হুডির');
    });

    test('controls: the un-hyphenated forms still tokenize identically', async () => {
        expect(await tsSafe('হুডি XL')).toBe('হুডি | xl');
        expect(await tsSafe('হুডি')).toBe('হুডি');
    });

    test('English/Banglish aliases are untouched by the boundary change', async () => {
        expect(await tsSafe('hoodie')).toBe('hoodie');
        expect(await tsSafe('hoodi')).toBe('hoodi');
    });

    test('the joined genitive "হুডির দাম" keeps its stem word intact for the SQL layer', async () => {
        // Retrieval keeps the raw token; grounding's termVariants stems it. The
        // hyphen fix must not have started splitting joined words.
        const safe = await tsSafe('হুডির দাম');
        expect(safe).toContain('হুডির');
        expect(safe).not.toContain('হুডি | র');
    });
});
