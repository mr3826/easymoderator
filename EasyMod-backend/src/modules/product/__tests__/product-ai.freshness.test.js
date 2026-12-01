'use strict';

/**
 * B4 (Batch 3 §8 / directives §7) — enrichment freshness inside
 * product-ai.service:
 *
 *  (b) crash-lost setImmediate with no stale-non-null sweep:
 *      processPendingProducts only selected `ai_processed_at IS NULL`, so a
 *      product whose enrichment job died mid-process (or whose row changed
 *      after a lost setImmediate) with a NON-NULL but stale ai_processed_at
 *      was never swept. The sweep must additionally catch rows whose
 *      updated_at trails-behind ai_processed_at by more than the staleness
 *      window (the window separates the enrichment write's own automatic
 *      updated_at bump — same instant, ±ms — from a real merchant edit).
 *  (c) out-of-order async enrichment clobbering newer merchant data:
 *      processProduct derived ai_* from a snapshot, then wrote unconditionally.
 *      A merchant edit landing between read and write got silently buried,
 *      and two racing jobs let the older computation win. The write must be a
 *      compare-and-set on the row's updated_at, and a CAS miss must skip both
 *      the ai_* write AND the re-embed (the newer edit carries its own
 *      trigger; the sweep is the backstop).
 *  (d) processProduct must not enrich/embed a deactivated product.
 *  (f) aliases feed ai_search_text (merchant alt-names are search text).
 *  merchant-authoritative pin: the pipeline only ever writes ai_* columns —
 *      never a merchant-owned column (no overwrite vector at all).
 */

process.env.NODE_ENV = 'test';

const mockVision = { visionEnabled: jest.fn(() => false) };
jest.mock('src/modules/ai/vision-policy.service', () => mockVision);
jest.mock('src/modules/ai/llm.service', () => ({ chat: jest.fn() }));

const mockEmbed = { embedProduct: jest.fn(() => Promise.resolve(true)) };
jest.mock('src/modules/product/product-embedding.service', () => mockEmbed);
const mockClip = { indexProductImage: jest.fn(() => Promise.resolve()) };
jest.mock('src/modules/product/clip-client.service', () => mockClip);

const mockEntity = {
    findOne: jest.fn(),
    findAll: jest.fn(() => Promise.resolve([])),
    update: jest.fn(() => Promise.resolve([1])),
};
jest.mock('src/modules/product/product.entity', () => mockEntity);

jest.mock('src/utils/structured-logger', () => ({
    createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logUsage: jest.fn() }),
}));

const { Op } = require('sequelize');
const { processProduct, processPendingProducts, deriveAttributesFromText } =
    require('src/modules/product/product-ai.service');

const MERCHANT_ROW = (overrides = {}) => ({
    id: 'p1',
    shop_id: 's1',
    is_active: true,
    name: 'Jamdani Saree',
    name_bn: 'জামদানি শাড়ি',
    aliases: ['shari', 'জামদানি'],
    category: 'saree',
    brand: 'Nakhi',
    sku: 'JD-01',
    description: 'Handwoven jamdani cotton saree',
    tags: ['festive'],
    variants: [{ option: 'Color', color: 'red' }],
    updated_at: new Date('2026-12-01T09:00:00.000Z'),
    ai_processed_at: new Date('2026-11-30T09:00:00.000Z'),
    update: jest.fn(function (data) { Object.assign(this, data); return Promise.resolve(this); }),
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
    mockVision.visionEnabled.mockReturnValue(false);
    mockEntity.update.mockResolvedValue([1]);
    mockEntity.findAll.mockResolvedValue([]);
});

describe('processProduct — merchant-write version guard (B4 c)', () => {
    it('CASes the ai_* write on the row version it derived from (updated_at in the WHERE)', async () => {
        mockEntity.findOne.mockResolvedValue(MERCHANT_ROW());

        await expect(processProduct('p1', 's1')).resolves.toBe(true);

        expect(mockEntity.update).toHaveBeenCalledTimes(1);
        const [payload, options] = mockEntity.update.mock.calls[0];
        expect(options.where).toEqual(expect.objectContaining({
            id: 'p1',
            shop_id: 's1',
            updated_at: new Date('2026-12-01T09:00:00.000Z'),
        }));
        expect(payload).toEqual(expect.objectContaining({ ai_processed_at: expect.any(Date) }));
    });

    it('the enrichment write only ever touches ai_* columns — merchant-authored data is never overwritten (authority pin)', async () => {
        mockEntity.findOne.mockResolvedValue(MERCHANT_ROW());
        await processProduct('p1', 's1');

        const [payload] = mockEntity.update.mock.calls[0];
        const merchantOwned = Object.keys(payload).filter((key) => !String(key).startsWith('ai_'));
        expect(merchantOwned).toEqual([]);
    });

    it('discards a stale derivation when a merchant edit landed mid-flight (0 rows CASed): no ai_* clobber, no re-embed', async () => {
        mockEntity.findOne.mockResolvedValue(MERCHANT_ROW());
        mockEntity.update.mockResolvedValueOnce([0]); // row version moved on

        await expect(processProduct('p1', 's1')).resolves.toBe(false);
        expect(mockEmbed.embedProduct).not.toHaveBeenCalled();
    });

    it('embeds the product only after a successful CAS write', async () => {
        mockEntity.findOne.mockResolvedValue(MERCHANT_ROW());
        await expect(processProduct('p1', 's1')).resolves.toBe(true);
        expect(mockEmbed.embedProduct).toHaveBeenCalledWith('p1', 's1');
    });
});

describe('processProduct — activation guard (B4 d)', () => {
    it('skips a deactivated product entirely: no ai_* write, no embed', async () => {
        mockEntity.findOne.mockResolvedValue(MERCHANT_ROW({ is_active: false }));

        await expect(processProduct('p1', 's1')).resolves.toBe(false);
        expect(mockEntity.update).not.toHaveBeenCalled();
        expect(mockEmbed.embedProduct).not.toHaveBeenCalled();
    });
});

describe('deriveAttributesFromText — merchant text is the source (B4 f)', () => {
    it('ai_search_text includes name, name_bn AND aliases (alt-names are search text)', () => {
        const attrs = deriveAttributesFromText(MERCHANT_ROW());
        expect(attrs.search_text).toContain('jamdani saree');
        expect(attrs.search_text).toContain('জামদানি শাড়ি');
        expect(attrs.search_text).toContain('shari');
        expect(attrs.search_text).toContain('জামদানি');
    });
});

describe('processPendingProducts — stale-non-null sweep (B4 b)', () => {
    it('selects never-processed rows PLUS rows whose updated_at trails ai_processed_at beyond the staleness window', async () => {
        mockEntity.findAll.mockResolvedValue([]);
        await processPendingProducts('s1');

        expect(mockEntity.findAll).toHaveBeenCalledTimes(1);
        const { where } = mockEntity.findAll.mock.calls[0][0];
        expect(where.shop_id).toBe('s1');
        expect(where.is_active).toBe(true);

        const branches = where[Op.or];
        expect(Array.isArray(branches)).toBe(true);
        expect(branches).toHaveLength(2);
        expect(branches[0]).toEqual(expect.objectContaining({ ai_processed_at: null }));

        const stale = branches[1];
        expect(stale.ai_processed_at).toEqual(expect.objectContaining({ [Op.ne]: null }));
        const stalenessBound = stale.updated_at[Op.gt];
        // A column-vs-column comparison: updated_at must trail beyond the
        // window, so enrichment's own same-instant updated_at bump never
        // re-queues the row (that would be the redundant-inference trap).
        const rendered = typeof stalenessBound?.val === 'string'
            ? stalenessBound.val
            : String(stalenessBound?.__literal ?? stalenessBound);
        expect(rendered).toMatch(/ai_processed_at/i);
        expect(rendered).toMatch(/interval/i);
    });

    it('processes the swept rows and counts them', async () => {
        mockEntity.findAll.mockResolvedValue([MERCHANT_ROW({ id: 'pA' }), MERCHANT_ROW({ id: 'pB' })]);
        mockEntity.findOne
            .mockResolvedValueOnce(MERCHANT_ROW({ id: 'pA' }))
            .mockResolvedValueOnce(MERCHANT_ROW({ id: 'pB' }));
        const result = await processPendingProducts('s1');
        expect(result).toEqual({ total: 2, processed: 2 });
        expect(mockEntity.update).toHaveBeenCalledTimes(2);
    });
});
