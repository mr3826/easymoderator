/**
 * Tests for customer-profile.service — best-effort real-name enrichment from the
 * Meta Graph user-profile API.
 *
 * Founder feedback 2026-06-12: every conversation showed "Customer" because the
 * webhook payload carries only the PSID. This service replaces that placeholder
 * with the real Facebook/Instagram name, and must NEVER throw on the hot path.
 */

jest.mock('axios');
jest.mock('../../../config/config', () => ({ metaAppSecret: 'app-secret' }));
const mockMetaChannelService = {
    findConnectedById: jest.fn(),
    findUniqueConnectedByShopAndPlatform: jest.fn(),
};
jest.mock('../../channel-providers/meta-channel.service', () => mockMetaChannelService);
jest.mock('../customer.entity', () => ({ findOne: jest.fn(), findByPk: jest.fn() }));

const axios = require('axios');
const metaChannelService = require('../../channel-providers/meta-channel.service');
const Customer = require('../customer.entity');
const {
    enrichCustomerNameFromMeta,
    isPlaceholderName,
    needsProfileRefresh,
    _private,
} = require('../customer-profile.service');
const originalProfileFlag = process.env.META_USER_PROFILE_ENABLED;

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
const hoursAgo = (hours) => minutesAgo(hours * 60);

const makeCustomer = (overrides = {}) => ({
    id: 'cust-1',
    shop_id: 'shop-1',
    name: 'Customer',
    metadata: {},
    update: jest.fn().mockResolvedValue(true),
    ...overrides,
});

const baseArgs = {
    customerId: 'cust-1',
    metaChannelId: 'mc-1',
    shopId: 'shop-1',
    platform: 'messenger',
    psid: 'fb-psid-9',
};

const withTransaction = () => {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const transactionSpy = jest.fn(async (work) => work(transaction));
    Customer.sequelize = { transaction: transactionSpy };
    return { transaction, transactionSpy };
};

beforeEach(() => {
    jest.clearAllMocks();
    _private.inFlightEnrichments.clear();
    Customer.findOne.mockReset();
    Customer.findByPk.mockReset();
    Customer.sequelize = undefined;
    process.env.META_USER_PROFILE_ENABLED = 'true';
    metaChannelService.findConnectedById.mockReset();
    metaChannelService.findUniqueConnectedByShopAndPlatform.mockReset();
    metaChannelService.findConnectedById.mockResolvedValue({
        id: 'mc-1',
        shop_id: 'shop-1',
        platform: 'facebook',
        status: 'CONNECTED',
        page_access_token_ct: 'page-token',
    });
    metaChannelService.findUniqueConnectedByShopAndPlatform.mockResolvedValue({
        id: 'mc-1',
        shop_id: 'shop-1',
        platform: 'facebook',
        status: 'CONNECTED',
        page_access_token_ct: 'page-token',
    });
});

afterAll(() => {
    if (originalProfileFlag === undefined) delete process.env.META_USER_PROFILE_ENABLED;
    else process.env.META_USER_PROFILE_ENABLED = originalProfileFlag;
});

describe('isPlaceholderName', () => {
    test.each(['Customer', 'Customer 1234', 'facebook user', 'Facebook User', 'messenger user', 'Instagram User', '', null, undefined])('treats "%s" as a placeholder', (n) => {
        expect(isPlaceholderName(n)).toBe(true);
    });
    test.each(['Evan Ahmed', 'Jia'])('treats "%s" as a real name', (n) => {
        expect(isPlaceholderName(n)).toBe(false);
    });
});

describe('needsProfileRefresh', () => {
    test('skips a complete profile synced within the refresh window', () => {
        expect(needsProfileRefresh({
            first_name: 'A', last_name: 'B', profile_pic: 'https://pic/x.jpg', profile_synced_at: minutesAgo(30),
        })).toBe(false);
    });

    test('refreshes a complete profile whose synced timestamp is stale', () => {
        expect(needsProfileRefresh({
            first_name: 'A', last_name: 'B', profile_pic: 'https://pic/x.jpg', profile_synced_at: hoursAgo(25),
        })).toBe(true);
    });

    test('does not refresh an incomplete profile within the negative-cache window', () => {
        expect(needsProfileRefresh({ profile_last_attempt_at: minutesAgo(10) })).toBe(false);
        expect(needsProfileRefresh({ first_name: 'A', profile_synced_at: minutesAgo(10) })).toBe(false);
    });

    test('retries an incomplete profile after the retry window', () => {
        expect(needsProfileRefresh({ profile_last_attempt_at: hoursAgo(2) })).toBe(true);
    });
});

describe('enrichCustomerNameFromMeta', () => {
    test('does not call Meta when profile enrichment is disabled', async () => {
        delete process.env.META_USER_PROFILE_ENABLED;
        Customer.findOne.mockResolvedValue(makeCustomer());

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(false);
        expect(Customer.findOne).not.toHaveBeenCalled();
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('replaces the placeholder with first+last name and stores profile pic', async () => {
        const customer = makeCustomer();
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockResolvedValue({ data: { first_name: 'Evan', last_name: 'Ahmed', profile_pic: 'https://pic/x.jpg' } });

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(true);
        expect(customer.update).toHaveBeenCalledWith(expect.objectContaining({
            name: 'Evan Ahmed',
            metadata: expect.objectContaining({
                first_name: 'Evan',
                last_name: 'Ahmed',
                profile_pic: 'https://pic/x.jpg',
                profile_complete: true,
            }),
        }));
        // appsecret_proof must be sent with page-token calls.
        const params = axios.get.mock.calls[0][1].params;
        expect(params.appsecret_proof).toBeDefined();
        expect(params.access_token).toBe('page-token');
    });

    test('uses the Instagram `name` field when first/last are absent', async () => {
        const customer = makeCustomer({ channel_user_id: 'ig-1' });
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockResolvedValue({ data: { name: 'Rahim Uddin', username: 'rahim' } });

        await enrichCustomerNameFromMeta({
            ...baseArgs,
            psid: 'ig-1',
        });

        expect(customer.update).toHaveBeenCalledWith(expect.objectContaining({ name: 'Rahim Uddin' }));
    });

    test('does not overwrite a real name when the complete profile is fresh', async () => {
        const customer = makeCustomer({
            name: 'Already Real',
            metadata: {
                first_name: 'Already',
                last_name: 'Real',
                profile_pic: 'https://pic/existing.jpg',
                profile_synced_at: minutesAgo(10),
            },
        });
        Customer.findOne.mockResolvedValue(customer);

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(false);
        expect(axios.get).not.toHaveBeenCalled();
        expect(customer.update).not.toHaveBeenCalled();
    });

    test('refreshes stale complete metadata (expiring picture URL) without overwriting the real name', async () => {
        const customer = makeCustomer({
            name: 'Already Real',
            metadata: {
                first_name: 'Already',
                last_name: 'Real',
                profile_pic: 'https://pic/expired.jpg',
                profile_synced_at: hoursAgo(25),
            },
        });
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockResolvedValue({ data: { first_name: 'Meta', last_name: 'Person', profile_pic: 'https://pic/fresh.jpg' } });

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(true);
        expect(customer.update).toHaveBeenCalledWith({
            metadata: expect.objectContaining({
                profile_pic: 'https://pic/fresh.jpg',
                profile_synced_at: expect.any(String),
            }),
        });
        expect(customer.update.mock.calls[0][0]).not.toHaveProperty('name');
    });

    test('fills missing profile metadata without overwriting a real name', async () => {
        const customer = makeCustomer({ name: 'Already Real', metadata: {} });
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockResolvedValue({ data: { first_name: 'Meta', last_name: 'Person', profile_pic: 'https://pic/meta.jpg' } });

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(true);
        expect(customer.update).toHaveBeenCalledWith({
            metadata: expect.objectContaining({
                first_name: 'Meta',
                last_name: 'Person',
                profile_pic: 'https://pic/meta.jpg',
            }),
        });
        expect(customer.update.mock.calls[0][0]).not.toHaveProperty('name');
    });

    test('uses the same explicit transaction for the locked read and update, merging fresh metadata and preserving merchant edits', async () => {
        const stale = makeCustomer({
            update: jest.fn(),
            metadata: { stale_marker: 'must-not-copy', profile_pic: 'https://pic/stale.jpg' },
        });
        const fresh = makeCustomer({
            name: 'Merchant Edited',
            metadata: { merchant_note: 'keep-me', profile_pic: 'https://pic/old.jpg' },
            update: jest.fn().mockResolvedValue(true),
        });
        Customer.findOne
            .mockResolvedValueOnce(stale)
            .mockResolvedValueOnce(fresh);
        axios.get.mockResolvedValue({ data: { first_name: 'Meta', last_name: 'Person', profile_pic: 'https://pic/meta.jpg' } });
        const { transaction, transactionSpy } = withTransaction();

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(true);
        expect(transactionSpy).toHaveBeenCalledTimes(1);
        expect(Customer.findOne).toHaveBeenNthCalledWith(1, expect.objectContaining({
            where: expect.objectContaining({ id: 'cust-1', shop_id: 'shop-1', meta_channel_id: 'mc-1' }),
        }));
        expect(Customer.findOne).toHaveBeenNthCalledWith(2, expect.objectContaining({
            where: expect.objectContaining({ id: 'cust-1', shop_id: 'shop-1', meta_channel_id: 'mc-1' }),
            transaction,
            lock: transaction.LOCK.UPDATE,
        }));
        expect(stale.update).not.toHaveBeenCalled();
        expect(fresh.update).toHaveBeenCalledTimes(1);
        expect(fresh.update).toHaveBeenCalledWith({
            metadata: expect.objectContaining({
                merchant_note: 'keep-me',
                first_name: 'Meta',
                last_name: 'Person',
                profile_pic: 'https://pic/meta.jpg',
            }),
        }, { transaction });
        expect(fresh.update.mock.calls[0][0].metadata).not.toHaveProperty('stale_marker');
        expect(fresh.update.mock.calls[0][0]).not.toHaveProperty('name');
    });

    test.each([
        ['deleted', null],
        ['from another shop', { shop_id: 'other-shop' }],
        ['from another channel', { meta_channel_id: 'mc-other' }],
        ['with a changed sender identity', { channel_user_id: 'other-psid' }],
    ])('leaves a freshly locked row untouched when it is %s during the fetch', async (_label, freshOverrides) => {
        const stale = makeCustomer({ update: jest.fn() });
        const fresh = freshOverrides === null
            ? null
            : makeCustomer({ ...freshOverrides, update: jest.fn() });
        Customer.findOne
            .mockResolvedValueOnce(stale)
            .mockResolvedValueOnce(fresh);
        axios.get.mockResolvedValue({ data: { first_name: 'Meta', last_name: 'Person', profile_pic: 'https://pic/meta.jpg' } });
        const { transaction } = withTransaction();

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(false);
        expect(stale.update).not.toHaveBeenCalled();
        if (fresh) expect(fresh.update).not.toHaveBeenCalled();
        expect(Customer.findOne).toHaveBeenNthCalledWith(2, expect.objectContaining({
            transaction,
            lock: transaction.LOCK.UPDATE,
        }));
    });

    test('rejects a customer row whose tenant or sender scope does not match', async () => {
        Customer.findOne.mockResolvedValue(makeCustomer({ shop_id: 'other-shop' }));

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(false);
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('is non-fatal when the Graph call fails and records a negative-cache marker in the locked transaction', async () => {
        const customer = makeCustomer();
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockRejectedValue({ response: { status: 403, data: { error: { code: 100, message: 'permission' } } } });
        const { transaction } = withTransaction();

        await expect(enrichCustomerNameFromMeta(baseArgs)).resolves.toBe(false);
        expect(customer.update).toHaveBeenCalledWith({
            metadata: expect.objectContaining({
                profile_last_error: '100',
                profile_last_attempt_at: expect.any(String),
            }),
        }, { transaction });
        expect(customer.update.mock.calls[0][0]).not.toHaveProperty('name');
    });

    test('does not retry inside the negative-cache window after a missing profile', async () => {
        const customer = makeCustomer({ metadata: { profile_last_attempt_at: minutesAgo(5), profile_last_error: 'EMPTY_PROFILE' } });
        Customer.findOne.mockResolvedValue(customer);

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(false);
        expect(axios.get).not.toHaveBeenCalled();
        expect(customer.update).not.toHaveBeenCalled();
    });

    test('deduplicates concurrent enrichment requests for the same customer', async () => {
        const customer = makeCustomer();
        Customer.findOne.mockResolvedValue(customer);
        let resolveRequest;
        const pending = new Promise((resolve) => { resolveRequest = resolve; });
        axios.get.mockReturnValue(pending);

        const first = enrichCustomerNameFromMeta(baseArgs);
        const second = enrichCustomerNameFromMeta(baseArgs);
        await new Promise((resolve) => setImmediate(resolve));
        expect(axios.get).toHaveBeenCalledTimes(1);
        expect(Customer.findOne).toHaveBeenCalledTimes(1);

        resolveRequest({ data: { first_name: 'Evan', last_name: 'Ahmed', profile_pic: 'https://pic/x.jpg' } });
        await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
        expect(axios.get).toHaveBeenCalledTimes(1);
    });

    test('ignores a non-HTTPS profile picture URL', async () => {
        const customer = makeCustomer();
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockResolvedValue({ data: { first_name: 'Evan', last_name: 'Ahmed', profile_pic: 'javascript:alert(1)' } });

        const updated = await enrichCustomerNameFromMeta(baseArgs);

        expect(updated).toBe(true);
        expect(customer.update.mock.calls[0][0].metadata.profile_pic).toBeUndefined();
    });

    test('skips when no channel/token can be resolved', async () => {
        Customer.findOne.mockResolvedValue(makeCustomer());
        metaChannelService.findUniqueConnectedByShopAndPlatform.mockResolvedValue(null);

        const updated = await enrichCustomerNameFromMeta({ customerId: 'cust-1', psid: 'p', shopId: 's', platform: 'messenger' });

        expect(updated).toBe(false);
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('uses the unique connected Facebook channel when no exact channel id is supplied', async () => {
        const customer = makeCustomer({ meta_channel_id: undefined });
        Customer.findOne.mockResolvedValue(customer);
        axios.get.mockResolvedValue({ data: { name: 'Unique Page User' } });

        const updated = await enrichCustomerNameFromMeta({
            customerId: 'cust-1',
            shopId: 'shop-1',
            platform: 'messenger',
            psid: 'p',
        });

        expect(updated).toBe(true);
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).toHaveBeenCalledWith(
            'shop-1',
            'facebook',
        );
    });

    test('does not fall back when an explicit channel belongs to another shop or is not routable', async () => {
        Customer.findOne.mockResolvedValue(makeCustomer());
        metaChannelService.findConnectedById.mockResolvedValue(null);

        const updated = await enrichCustomerNameFromMeta({
            customerId: 'cust-1',
            metaChannelId: 'foreign-channel',
            shopId: 'shop-1',
            platform: 'messenger',
            psid: 'p',
        });

        expect(updated).toBe(false);
        expect(metaChannelService.findConnectedById).toHaveBeenCalledWith('foreign-channel', {
            shopId: 'shop-1',
            platform: 'facebook',
        });
        expect(metaChannelService.findUniqueConnectedByShopAndPlatform).not.toHaveBeenCalled();
        expect(axios.get).not.toHaveBeenCalled();
    });
});
