'use strict';

/**
 * Customer 360 Lite + Sales Opportunities against REAL PostgreSQL, through
 * the real Express app, auth and shop membership. Opportunity detection uses
 * the real Stage-2 classifier and the real advisory-lock sweep.
 */

jest.mock('../../notification/merchant-notification.service', () => ({
    notifyShop: jest.fn().mockResolvedValue({ queued: true }),
}));

const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { createFixtures } = require('../../../../tests/helpers/pilot-intelligence.fixtures');
const opportunityService = require('../opportunity.service');
const orderService = require('../../order/order.service');
const { CustomerOpportunity, ShopPilotFeatures, AuditLog } = require('../../entities');
const { sequelize } = require('../../../utils/database/database-setup');

const app = require('../../../app');

const fx = createFixtures('Customer Intelligence IT');
const auth = (user, shop) => ({ Authorization: `Bearer ${fx.tokenFor(user, shop ? shop.id : null)}` });
const liveFor = (shop, customer) => CustomerOpportunity.findAll({
    where: { shop_id: shop.id, customer_id: customer.id, status: ['OPEN', 'ACTIONED'] },
});

afterAll(async () => {
    await fx.cleanup();
});

async function intentConversation(shop, overrides = {}, messages = [['I want to order this panjabi', 90], ['delivery charge koto?', 80]]) {
    const customer = await fx.makeCustomer(shop, overrides);
    const conversation = await fx.makeConversation(shop, customer);
    for (const [text, minutesAgo] of messages) await fx.addCustomerMessage(conversation, text, minutesAgo);
    return { customer, conversation };
}

describe('opportunity detection', () => {
    test('a high-intent conversation that stopped becomes one explainable OPEN opportunity, idempotently', async () => {
        const shop = await fx.makeShop();
        const { customer, conversation } = await intentConversation(shop);

        const first = await opportunityService.detectForShop(shop.id);
        expect(first.created).toBe(1);
        const [opportunity] = await liveFor(shop, customer);
        expect(opportunity).toMatchObject({
            status: 'OPEN', strength: 'HIGH', conversation_id: conversation.id, detector_version: 'opportunity-detector/1.0.0',
        });
        expect(opportunity.reasons).toEqual(expect.arrayContaining(['PURCHASE_INTENT', 'ASKED_DELIVERY_CHARGE']));
        expect(opportunity.signals.every((s) => s.message_id && s.rule)).toBe(true);
        expect(JSON.stringify(opportunity.signals)).not.toContain('panjabi');

        // Replays, overlapping instances and re-runs never duplicate.
        const reruns = await Promise.all([1, 2, 3].map(() => opportunityService.detectForShop(shop.id)));
        expect(reruns.reduce((n, r) => n + r.created, 0)).toBe(0);
        expect(await CustomerOpportunity.count({ where: { shop_id: shop.id, customer_id: customer.id } })).toBe(1);
    });

    test('new signals from the same customer update the live opportunity instead of adding another', async () => {
        const shop = await fx.makeShop();
        const { customer, conversation } = await intentConversation(shop, {}, [['black panjabi ache?', 200], ['cash on delivery hobe?', 190]]);
        await opportunityService.detectForShop(shop.id);
        const [before] = await liveFor(shop, customer);
        expect(before.strength).toBe('MEDIUM');

        await fx.addCustomerMessage(conversation, 'ami eta nibo', 60);
        const result = await opportunityService.detectForShop(shop.id);
        expect(result).toMatchObject({ created: 0, updated: 1 });
        const [after] = await liveFor(shop, customer);
        expect(after.id).toBe(before.id);
        expect(after.strength).toBe('HIGH');
        expect(after.reasons).toContain('PURCHASE_INTENT');
    });

    test.each([
        ['still chatting (inside the quiet period)', [['I want to order this', 5]]],
        ['a single availability question', [['black panjabi ache?', 90]]],
        ['explicit cancel after intent', [['I want to order this', 90], ['order cancel', 85]]],
        ['negated intent', [['order korbo na', 90], ['thanks', 85]]],
    ])('no opportunity when %s', async (_label, messages) => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop, {}, messages);
        await opportunityService.detectForShop(shop.id);
        expect(await liveFor(shop, customer)).toHaveLength(0);
    });

    test('an opted-out customer is never turned into a follow-up task', async () => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop, {
            messaging_consent: { facebook: { opted_in: false, opted_out_at: new Date().toISOString() } },
        });
        await opportunityService.detectForShop(shop.id);
        expect(await liveFor(shop, customer)).toHaveLength(0);
    });

    test('an abandoned checkout session is a strong signal with its products', async () => {
        const shop = await fx.makeShop();
        const { customer, conversation } = await intentConversation(shop, {}, [['hello', 120]]);
        const productId = uuidv4();
        await sequelize.query(`
            INSERT INTO order_sessions (id, shop_id, customer_id, customer_channel_id, channel, current_step, step_data, status, automation_mode, confidence_threshold, last_activity_at, created_at, updated_at)
            VALUES (:id, :shopId, :customerId, :psid, 'messenger', 'COLLECTING_ADDRESS', :stepData, 'ABANDONED', 'DRAFT', 60, :at, NOW(), NOW())`, {
            replacements: {
                id: uuidv4(), shopId: shop.id, customerId: customer.id, psid: customer.channel_user_id,
                stepData: JSON.stringify({ cart: [{ product_id: productId, name: 'Black Panjabi', quantity: 2 }] }),
                at: new Date(Date.now() - 110 * 60000),
            },
        });
        await opportunityService.detectForShop(shop.id);
        const [opportunity] = await liveFor(shop, customer);
        expect(opportunity).toMatchObject({ strength: 'HIGH', conversation_id: conversation.id });
        expect(opportunity.reasons).toContain('CHECKOUT_STARTED');
        expect(opportunity.product_refs).toEqual([{ product_id: productId, name: 'Black Panjabi', quantity: 2 }]);
    });

    test('the database refuses a second live opportunity for the same customer', async () => {
        const shop = await fx.makeShop();
        const customer = await fx.makeCustomer(shop);
        const row = {
            shop_id: shop.id, customer_id: customer.id, status: 'OPEN', strength: 'HIGH',
            first_signal_at: new Date(), last_signal_at: new Date(), detector_version: 'test',
        };
        await CustomerOpportunity.create(row);
        await expect(CustomerOpportunity.create({ ...row, status: 'ACTIONED' }))
            .rejects.toMatchObject({ name: 'SequelizeUniqueConstraintError' });
        // A resolved one does not block a new live one.
        await CustomerOpportunity.update({ status: 'DISMISSED' }, { where: { shop_id: shop.id, customer_id: customer.id } });
        await expect(CustomerOpportunity.create(row)).resolves.toBeTruthy();
    });
});

describe('opportunity lifecycle', () => {
    test('an order for the customer converts the opportunity immediately and exactly once', async () => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const [opportunity] = await liveFor(shop, customer);

        const order = await fx.makeOrder(shop, { customer_id: customer.id, customer_phone: '01720000001' });
        expect(await opportunityService.convertForOrder(order)).toBe(1);
        expect(await opportunityService.convertForOrder(order)).toBe(0);
        await opportunityService.detectForShop(shop.id);

        await opportunity.reload();
        expect(opportunity).toMatchObject({ status: 'CONVERTED', converted_order_id: order.id, resolution_reason: 'ORDER_CREATED' });
        expect(await CustomerOpportunity.count({ where: { shop_id: shop.id, customer_id: customer.id } })).toBe(1);
    });

    test('an unlinked phone order converts through the sweep (read-time phone association)', async () => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop, { phone: '+8801720000002' });
        await opportunityService.detectForShop(shop.id);
        await fx.makeOrder(shop, { customer_id: null, customer_phone: '01720000002' });
        const result = await opportunityService.detectForShop(shop.id);
        expect(result.converted).toBe(1);
        expect(await liveFor(shop, customer)).toHaveLength(0);
    });

    test('the real order-creation path converts through its post-commit hook', async () => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const { Product } = require('../../entities');
        const product = await Product.create({ shop_id: shop.id, name: 'Pilot Panjabi', price: 1500, quantity: 10, track_quantity: false });
        const subscriptionService = require('../../subscription/subscription.service');
        jest.spyOn(subscriptionService, 'checkOrderLimit').mockResolvedValue(true);
        jest.spyOn(subscriptionService, 'trackUsage').mockResolvedValue({ transactionId: null });
        const order = await orderService.createOrderInternal(shop.id, {
            customer_id: customer.id,
            customer_name: 'Pilot Customer',
            customer_phone: '01720000003',
            delivery_address: 'House 12, Road 5, Dhanmondi, Dhaka',
            channel: 'messenger',
            order_status: 'confirmed',
            payment_status: 'paid',
            items: [{ product_id: product.id, quantity: 1 }],
        }, null, { testAuthority: true });
        const opportunity = await CustomerOpportunity.findOne({ where: { shop_id: shop.id, customer_id: customer.id } });
        expect(opportunity).toMatchObject({ status: 'CONVERTED', converted_order_id: order.id });
    });

    test('a dismissed opportunity does not come back without new customer intent', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const { customer, conversation } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const [opportunity] = await liveFor(shop, customer);

        const dismissed = await request(app)
            .post(`/api/customer-intelligence/opportunities/${opportunity.id}/dismiss`)
            .set(auth(owner, shop))
            .send({ reason: 'NOT_INTERESTED' });
        expect(dismissed.status).toBe(200);
        expect(dismissed.body.data.status).toBe('DISMISSED');
        expect(await AuditLog.findOne({ where: { shop_id: shop.id, action: 'OPPORTUNITY_DISMISSED', resource_id: opportunity.id } }))
            .toBeTruthy();

        await opportunityService.detectForShop(shop.id);
        expect(await liveFor(shop, customer)).toHaveLength(0);

        await fx.addCustomerMessage(conversation, 'I want to order two of these', 40);
        await opportunityService.detectForShop(shop.id);
        expect(await liveFor(shop, customer)).toHaveLength(1);
    });

    test('merchant actions are state-checked: contacted once, then a repeat is a 409', async () => {
        const shop = await fx.makeShop();
        const staff = await fx.makeMember(shop, 'staff');
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const [opportunity] = await liveFor(shop, customer);
        const url = `/api/customer-intelligence/opportunities/${opportunity.id}/contacted`;

        expect((await request(app).post(url).set(auth(staff, shop)).send({})).status).toBe(200);
        const again = await request(app).post(url).set(auth(staff, shop)).send({});
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('OPPORTUNITY_STATE_CONFLICT');
        expect((await request(app)
            .post(`/api/customer-intelligence/opportunities/${opportunity.id}/dismiss`)
            .set(auth(staff, shop)).send({ reason: 'MADE_UP' })).status).toBe(400);
    });

    test('stale opportunities expire', async () => {
        const shop = await fx.makeShop();
        const { customer, conversation } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const [opportunity] = await liveFor(shop, customer);
        // A week later nothing new happened: messages, thread and signal are all old.
        const eightDays = 8 * 24 * 60;
        await sequelize.query(`UPDATE messages SET created_at = NOW() - INTERVAL '8 days' WHERE conversation_id = :id`, {
            replacements: { id: conversation.id },
        });
        await fx.backdate('conversations', conversation.id, eightDays, 'updated_at');
        await fx.backdate('customer_opportunities', opportunity.id, eightDays, 'last_signal_at');
        const result = await opportunityService.detectForShop(shop.id);
        expect(result.expired).toBe(1);
        await opportunity.reload();
        expect(opportunity).toMatchObject({ status: 'EXPIRED', resolution_reason: 'NO_ACTIVITY' });
    });
});

describe('Customer 360 API', () => {
    test('list and detail reflect this shop\'s orders, outcomes, timeline and opportunities', async () => {
        const shop = await fx.makeShop();
        const staff = await fx.makeMember(shop, 'staff');
        const repeat = await fx.makeCustomer(shop, { name: 'Repeat Buyer', phone: '01730000001' });
        await fx.makeOrder(shop, { customer_id: repeat.id, customer_phone: '01730000001', total: 1000, delivery_status: 'delivered', delivered_at: new Date(), delivery_tracking_code: 'T1' });
        await fx.makeOrder(shop, { customer_id: repeat.id, customer_phone: '01730000001', total: 2000, order_status: 'delivered', delivery_status: 'delivered', delivery_tracking_code: 'T2' });
        // An unlinked manual order to the same phone, stored in another spelling.
        await fx.makeOrder(shop, { customer_id: null, customer_phone: '+8801730000001', total: 500, order_status: 'cancelled' });
        const { customer: interested } = await intentConversation(shop, { name: 'Interested Shopper' });
        await opportunityService.detectForShop(shop.id);

        const list = await request(app).get('/api/customer-intelligence/customers').set(auth(staff, shop));
        expect(list.status).toBe(200);
        const byName = Object.fromEntries(list.body.data.map((c) => [c.name, c]));
        expect(byName['Repeat Buyer']).toMatchObject({
            state: 'REPEAT_BUYER', total_orders: 3, delivered_orders: 2, delivered_value: 3000, open_opportunity: null,
        });
        expect(byName['Interested Shopper']).toMatchObject({ state: 'INTERESTED', open_opportunity: { strength: 'HIGH' } });

        const opportunitiesView = await request(app)
            .get('/api/customer-intelligence/customers?view=opportunities').set(auth(staff, shop));
        expect(opportunitiesView.body.data.map((c) => c.id)).toEqual([interested.id]);

        const search = await request(app)
            .get('/api/customer-intelligence/customers?search=%2B8801730000001').set(auth(staff, shop));
        expect(search.body.data.map((c) => c.id)).toEqual([repeat.id]);

        const detail = await request(app).get(`/api/customer-intelligence/customers/${repeat.id}`).set(auth(staff, shop));
        expect(detail.status).toBe(200);
        expect(detail.body.data.summary).toMatchObject({
            total_orders: 3, delivered_orders: 2, cancelled_orders: 1, delivered_value: 3000, ordered_value: 3000,
        });
        expect(detail.body.data.orders.map((o) => o.link).sort()).toEqual(['CUSTOMER', 'CUSTOMER', 'PHONE_MATCH']);
        expect(detail.body.data.timeline.map((e) => e.type)).toEqual(expect.arrayContaining([
            'ORDER_PLACED', 'ORDER_DELIVERED', 'ORDER_CANCELLED', 'CUSTOMER_FIRST_SEEN',
        ]));
        expect(detail.body.data.rto_signal).toMatchObject({ available: true, tier: 'clear' });
    });

    test('another shop\'s customer and opportunity ids return 404 and change nothing', async () => {
        const shopA = await fx.makeShop();
        const shopB = await fx.makeShop();
        const ownerB = await fx.makeMember(shopB, 'owner');
        const { customer } = await intentConversation(shopA);
        await opportunityService.detectForShop(shopA.id);
        const [opportunity] = await liveFor(shopA, customer);

        expect((await request(app).get(`/api/customer-intelligence/customers/${customer.id}`).set(auth(ownerB, shopB))).status).toBe(404);
        expect((await request(app).post(`/api/customer-intelligence/opportunities/${opportunity.id}/dismiss`)
            .set(auth(ownerB, shopB)).send({ reason: 'OTHER' })).status).toBe(404);
        const list = await request(app).get('/api/customer-intelligence/customers').set(auth(ownerB, shopB));
        expect(list.body.data.map((c) => c.id)).not.toContain(customer.id);
        await opportunity.reload();
        expect(opportunity.status).toBe('OPEN');
    });

    test('a shop without the pilot flag is told so, and the status endpoint always answers', async () => {
        const shop = await fx.makeShop({ customerIntelligence: false, orderConfidenceMode: 'off' });
        const owner = await fx.makeMember(shop, 'owner');
        const status = await request(app).get('/api/customer-intelligence/status').set(auth(owner, shop));
        expect(status.body.data).toEqual({ customer_intelligence: false, order_confidence_mode: 'off' });
        const list = await request(app).get('/api/customer-intelligence/customers').set(auth(owner, shop));
        expect(list.status).toBe(409);
        expect(list.body.code).toBe('FEATURE_DISABLED');
        expect((await request(app).get('/api/customer-intelligence/customers')).status).toBe(401);
    });
});

describe('opportunities summary delivery chain (M09)', () => {
    test('lead → conversion → delivery outcome surfaces in the aggregate', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const order = await fx.makeOrder(shop, {
            customer_id: customer.id, order_status: 'delivered', delivery_status: 'delivered', delivered_at: new Date(),
        });
        expect(await opportunityService.convertForOrder(order)).toBe(1);

        const res = await request(app).get('/api/customer-intelligence/opportunities/summary').set(auth(owner, shop));
        expect(res.status).toBe(200);
        expect(res.body.data.by_status.CONVERTED).toBe(1);
        expect(res.body.data.conversion_rate).toBe(1);
        expect(res.body.data.converted_outcomes).toMatchObject({
            delivered: 1, returned: 0, cancelled: 0, in_progress: 0, orders_scanned: 1, complete: true,
        });
    });

    test('a dispatched-then-cancelled converted order counts cancelled, not returned (real PG)', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const order = await fx.makeOrder(shop, {
            customer_id: customer.id,
            order_status: 'cancelled',
            delivery_status: 'cancelled',
            delivery_consignment_id: `CI-${uuidv4()}`,
            delivery_dispatched_at: new Date(),
        });
        await opportunityService.convertForOrder(order);
        const res = await request(app).get('/api/customer-intelligence/opportunities/summary').set(auth(owner, shop));
        expect(res.body.data.converted_outcomes).toMatchObject({ cancelled: 1, returned: 0, complete: true });
    });

    test('another shop\'s converted orders never enter this shop\'s outcomes', async () => {
        const shopA = await fx.makeShop();
        const shopB = await fx.makeShop();
        const ownerB = await fx.makeMember(shopB, 'owner');
        const { customer } = await intentConversation(shopA);
        await opportunityService.detectForShop(shopA.id);
        const orderA = await fx.makeOrder(shopA, { customer_id: customer.id, order_status: 'cancelled', delivery_status: 'returned' });
        await opportunityService.convertForOrder(orderA);

        const res = await request(app).get('/api/customer-intelligence/opportunities/summary').set(auth(ownerB, shopB));
        expect(res.status).toBe(200);
        expect(res.body.data.detected).toBe(0);
        expect(res.body.data.converted_outcomes).toMatchObject({ returned: 0, orders_scanned: 0, complete: true });
    });

    test('summary is 409 FEATURE_DISABLED while /status keeps answering for a flag-off shop', async () => {
        const shop = await fx.makeShop({ customerIntelligence: false, orderConfidenceMode: 'off' });
        const owner = await fx.makeMember(shop, 'owner');
        const blocked = await request(app).get('/api/customer-intelligence/opportunities/summary').set(auth(owner, shop));
        expect(blocked.status).toBe(409);
        expect(blocked.body.code).toBe('FEATURE_DISABLED');
        const status = await request(app).get('/api/customer-intelligence/status').set(auth(owner, shop));
        expect(status.status).toBe(200);
        expect(status.body.data.customer_intelligence).toBe(false);
        expect((await request(app).get('/api/customer-intelligence/opportunities/summary')).status).toBe(401);
    });
});

describe('M09 continuation — ambiguity, suppression, segments, demand (CI-01/03/05/06/13)', () => {
        const { Product, OrderItem, Conversation, ProductVariant } = require('../../entities');
        const productDemandService = require('../product-demand.service');
        const DAY = 86400000;

    test('CI-01: two customers with the same number in different spellings never both convert', async () => {
        const shop = await fx.makeShop();
        const a = await intentConversation(shop, { phone: '01711111111' });
        const b = await intentConversation(shop, { phone: '+8801711111111' });
        await opportunityService.detectForShop(shop.id);
        expect((await liveFor(shop, a.customer)).length + (await liveFor(shop, b.customer)).length).toBe(2);

        // Hook: unlinked order, ambiguous phone → nothing converts.
        const order = await fx.makeOrder(shop, { customer_id: null });
        expect(await opportunityService.convertForOrder(order)).toBe(0);
        expect((await liveFor(shop, a.customer)).length).toBe(1);
        expect((await liveFor(shop, b.customer)).length).toBe(1);

        // Sweep: same verdict, honestly reported.
        const sweep = await opportunityService.detectForShop(shop.id);
        expect(sweep.converted).toBe(0);
        expect(sweep.conversion_ambiguous_skipped).toBe(2);

        // Disambiguate (b gets its own number) → the single owner converts.
        await b.customer.update({ phone: '01922222222' });
        const after = await opportunityService.detectForShop(shop.id);
        expect(after.converted).toBe(1);
        expect((await CustomerOpportunity.count({ where: { shop_id: shop.id, status: 'CONVERTED' } }))).toBe(1);
        const converted = await CustomerOpportunity.findOne({ where: { shop_id: shop.id, status: 'CONVERTED' } });
        expect(converted.customer_id).toBe(a.customer.id);
        // The other live row remains untouched — no silent merge, no guess.
        expect((await liveFor(shop, b.customer)).length).toBe(1);
    });

    test('CI-01 review-H1: a zero-stripped co-owner spelling is still ambiguity (hook AND sweep)', async () => {
        const shop = await fx.makeShop();
        const a = await intentConversation(shop, { phone: '01711111111' });
        const b = await intentConversation(shop, { phone: '1711111111' });
        await opportunityService.detectForShop(shop.id);
        expect((await liveFor(shop, a.customer)).length + (await liveFor(shop, b.customer)).length).toBe(2);

        // Hook: findCustomersByPhone must see BOTH stored spellings -> refuse.
        const order = await fx.makeOrder(shop, { customer_id: null, customer_phone: '+8801711111111' });
        expect(await opportunityService.convertForOrder(order)).toBe(0);

        // Sweep: normalized fan-out marks the order ambiguous even though a
        // variants-only owner count would find just A.
        const sweep = await opportunityService.detectForShop(shop.id);
        expect(sweep.converted).toBe(0);
        expect(sweep.conversion_ambiguous_skipped).toBe(2);
        expect((await liveFor(shop, a.customer)).length).toBe(1);
        expect((await liveFor(shop, b.customer)).length).toBe(1);
    });

    test('CI-03: an opt-out recorded mid-flight resolves the live row (system dismissal)', async () => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const [live] = await liveFor(shop, customer);
        expect(live).toBeDefined();

        await customer.update({ messaging_consent: { facebook: { opted_out_at: new Date().toISOString() } } });
        const result = await opportunityService.detectForShop(shop.id);
        expect(result.suppressed).toBe(1);

        const row = await CustomerOpportunity.findByPk(live.id);
        expect(row).toMatchObject({
            status: 'DISMISSED', resolution_reason: 'OPTED_OUT', resolved_by: null,
        });
        // No resurrection: further runs keep it resolved.
        await opportunityService.detectForShop(shop.id);
        expect(await CustomerOpportunity.count({ where: { shop_id: shop.id, status: ['OPEN', 'ACTIONED'] } })).toBe(0);
    });

    test('CI-03: a decline message after purchase intent dismisses as CUSTOMER_DECLINED', async () => {
        const shop = await fx.makeShop();
        const { customer, conversation } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        expect((await liveFor(shop, customer)).length).toBe(1);

        // The decline must also be past the 30-minute quiet gate, exactly like a
        // real follow-up decision: positive at 90/80 min, decline at 45 min.
        await fx.addCustomerMessage(conversation, 'no more messages please', 45);
        const result = await opportunityService.detectForShop(shop.id);
        expect(result.suppressed).toBe(1);
        const row = await CustomerOpportunity.findOne({ where: { shop_id: shop.id, customer_id: customer.id } });
        expect(row).toMatchObject({ status: 'DISMISSED', resolution_reason: 'CUSTOMER_DECLINED', resolved_by: null });
    });

    test('CI-05: a beyond-cap tail conversation is scanned on the next rotation slot, not starved', async () => {
        const shop = await fx.makeShop();
        const tail = await intentConversation(shop);

        // 250 filler conversations, ALL newer than the tail; the tail sits at
        // index 250 — outside slice 0 (rows 0..199), inside slice 1 (200..).
        const filler = [];
        for (let i = 0; i < 250; i += 1) {
            const customer = await fx.makeCustomer(shop);
            const conversation = await fx.makeConversation(shop, customer);
            filler.push(conversation.id);
            const at = new Date(Date.now() - (1 + i) * 60000);
            await sequelize.query('UPDATE conversations SET updated_at = :at WHERE id = :id', { replacements: { at, id: conversation.id } });
        }
        const [tailConversation] = await Conversation.findAll({ where: { customer_id: tail.customer.id }, attributes: ['id'] });
        await sequelize.query('UPDATE conversations SET updated_at = now() - interval \'300 minutes\' WHERE id = :id', { replacements: { id: tailConversation.id } });

        const total = await Conversation.count({ where: { shop_id: shop.id } });
        expect(total).toBe(251);
        const base = Math.floor(Date.now() / (10 * 60000)) * (10 * 60000);
        const atBase = opportunityService.rotationWindow(total, base);
        const atNext = opportunityService.rotationWindow(total, base + 10 * 60000);
        expect([atBase.offset, atNext.offset].sort((x, y) => x - y)).toEqual([0, 200]);

        const runOffset0 = await opportunityService.detectForShop(shop.id, { now: new Date(atBase.offset === 0 ? base : base + 10 * 60000) });
        expect(runOffset0).toMatchObject({ slice_offset: 0, conversations_total: 251, created: 0 });
        const runOffset200 = await opportunityService.detectForShop(shop.id, { now: new Date(atBase.offset === 0 ? base + 10 * 60000 : base) });
        expect(runOffset200.slice_offset).toBe(200);
        expect(runOffset200.created).toBe(1);
        expect((await liveFor(shop, tail.customer)).length).toBe(1);

        await Conversation.destroy({ where: { id: filler } });
    });

    test('hook and sweep racing the same order produce exactly one CONVERTED row', async () => {
        const shop = await fx.makeShop();
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const order = await fx.makeOrder(shop, { customer_id: customer.id });

        const [hook, sweep] = await Promise.all([
            opportunityService.convertForOrder(order),
            opportunityService.convertLiveOpportunities(shop.id),
        ]);
        expect(hook + (sweep.converted || 0)).toBe(1);
        expect(await CustomerOpportunity.count({ where: { shop_id: shop.id, status: 'CONVERTED' } })).toBe(1);
    });

    test('CI-06: segments answer over the API with honest coverage and 400 on view collision', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const repeater = await fx.makeCustomer(shop, { name: 'Repeat Rahim', phone: '01700000001' });
        const single = await fx.makeCustomer(shop, { name: 'Single Karim', phone: '01700000002' });
        const returner = await fx.makeCustomer(shop, { name: 'Return Rana', phone: '01700000003' });

        const mkDelivered = (customer) => fx.makeOrder(shop, {
            customer_id: customer.id, order_status: 'delivered',
            delivered_at: new Date(Date.now() - DAY).toISOString(),
        });
        await mkDelivered(repeater);
        await mkDelivered(repeater);
        await mkDelivered(single);
        await fx.makeOrder(shop, { customer_id: returner.id, order_status: 'processing', delivery_status: 'returned' });

        const res = await request(app).get('/api/customer-intelligence/customers?segment=repeat_buyer').set(auth(owner, shop));
        expect(res.status).toBe(200);
        expect(res.body.data.map((r) => r.name)).toEqual(['Repeat Rahim']);
        expect(res.body).toMatchObject({
            segment: 'repeat_buyer',
            segment_definitions_version: 'customer-segments/1.0.0',
            segment_coverage: { customers_total: 3, complete: true, cap: 2000 },
        });

        const returned = await request(app).get('/api/customer-intelligence/customers?segment=returned_history').set(auth(owner, shop));
        expect(returned.body.data.map((r) => r.name)).toEqual(['Return Rana']);

        const clash = await request(app).get('/api/customer-intelligence/customers?segment=inactive&view=opportunities').set(auth(owner, shop));
        expect(clash.status).toBe(400);

        const inactive = await request(app).get('/api/customer-intelligence/customers?segment=inactive').set(auth(owner, shop));
        expect(inactive.body.data).toHaveLength(0); // everyone is <90d active
        expect(inactive.body.segment_coverage.complete).toBe(true);
    });

    test('CI-13: product-demand counts the lead→order→delivered chain on separate denominators', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const product = await Product.create({
            shop_id: shop.id, name: 'Panjabi Black', price: 1200, slug: `it-panjabi-${uuidv4().slice(0, 8)}`,
        });
        const variant = await ProductVariant.create({
            product_id: product.id, shop_id: shop.id, option_name: 'Size', option_value: 'L', price: 1200, quantity: 10,
        });
        const { customer } = await intentConversation(shop);

        // Inquiry: a detected opportunity referencing the product.
        await opportunityService.detectForShop(shop.id);
        const [opportunity] = await liveFor(shop, customer);
        await opportunity.update({
            product_refs: [{ product_id: product.id, name: 'Panjabi Black', quantity: 2 }],
            reasons: [...opportunity.reasons, 'ASKED_VARIANT'],
        });

        // Funnel: two recorded events (one with a variant id, one without).
        await AuditLog.bulkCreate([
            { shop_id: shop.id, action: 'funnel:storefront_add_to_cart', resource_type: 'funnel_event', resource_id: 'it-1', metadata: { product_id: product.id, variant_id: variant.id } },
            { shop_id: shop.id, action: 'funnel:storefront_add_to_cart', resource_type: 'funnel_event', resource_id: 'it-2', metadata: { product_id: product.id } },
            { shop_id: shop.id, action: 'funnel:storefront_product_view', resource_type: 'funnel_event', resource_id: 'it-3', metadata: { product_id: product.id } },
        ]);

        // Orders: a delivered order with 4 units (variant recorded) + a pending 1 unit (no variant).
        const deliveredOrder = await fx.makeOrder(shop, {
            order_status: 'delivered', delivered_at: new Date(Date.now() - DAY).toISOString(),
        });
        const pendingOrder = await fx.makeOrder(shop, { order_status: 'confirmed' });
        await OrderItem.bulkCreate([
            { order_id: deliveredOrder.id, product_id: product.id, variant_id: variant.id, quantity: 4, price: 1200, total: 4800 },
            { order_id: pendingOrder.id, product_id: product.id, variant_id: null, quantity: 1, price: 1200, total: 1200 },
        ]);

        const res = await request(app).get('/api/customer-intelligence/product-demand?days=30').set(auth(owner, shop));
        expect(res.status).toBe(200);
        const line = res.body.data.top.find((t) => t.product_id === product.id);
        expect(line).toMatchObject({
            product_name: 'Panjabi Black', product_missing: false,
            inquiry_opportunities: 1, inquiry_units: 2,
            view_events: 1, cart_events: 2,
            ordered_units: 5, delivered_units: 4,
        });
        expect(line.variants).toEqual(expect.arrayContaining([
            expect.objectContaining({ variant_id: variant.id, ordered_units: 4, delivered_units: 4, cart_events: 1 }),
        ]));
        expect(res.body.data.variant_questions).toEqual({ opportunities: 1, linked_to_products: false });
        expect(res.body.data.coverage.complete).toBe(true);

        // Deleting the product keeps the recorded line, flagged missing.
        // (fx.cleanup removes variants/products in FK order at afterAll.)
        await product.destroy();
        const after = await request(app).get('/api/customer-intelligence/product-demand?days=30').set(auth(owner, shop));
        const gone = after.body.data.top.find((t) => t.product_id === product.id);
        expect(gone).toMatchObject({ product_name: 'Panjabi Black', product_missing: true, ordered_units: 5 });
    });

    test('CI-08: the API serves expires_at, contactability, actor ids and the sort echo', async () => {
        const shop = await fx.makeShop();
        const owner = await fx.makeMember(shop, 'owner');
        const { customer } = await intentConversation(shop);
        await opportunityService.detectForShop(shop.id);
        const [live] = await liveFor(shop, customer);

        const res = await request(app)
            .get('/api/customer-intelligence/opportunities?status=RESOLVED&strength=HIGH&sort=recent')
            .set(auth(owner, shop));
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ sort: 'recent', total: 0 }); // nothing resolved yet

        const list = await request(app).get('/api/customer-intelligence/opportunities').set(auth(owner, shop));
        const row = list.body.data[0];
        expect(row.expires_at).toBeTruthy();
        expect(new Date(row.expires_at).getTime())
            .toBe(new Date(row.last_signal_at).getTime() + 7 * DAY);
        expect(row.contactability).toMatchObject({ platform: 'facebook' });
        expect(row).toHaveProperty('actioned_by');
        expect(row).toHaveProperty('resolved_by');

        // Dismiss with a reason → RESOLVED alias sees it and summary groups it.
        await request(app).post(`/api/customer-intelligence/opportunities/${live.id}/dismiss`)
            .set(auth(owner, shop)).send({ reason: 'NOT_INTERESTED' });
        const resolved = await request(app).get('/api/customer-intelligence/opportunities?status=RESOLVED').set(auth(owner, shop));
        expect(resolved.body.data.map((r) => r.id)).toEqual([live.id]);
        const summary = await request(app).get('/api/customer-intelligence/opportunities/summary').set(auth(owner, shop));
        expect(summary.body.data.dismissed_by_reason).toMatchObject({ NOT_INTERESTED: 1 });
    });
});

describe('pilot flags are platform-controlled', () => {
    test('a shop member cannot enable or change pilot flags through shop settings', async () => {
        const shop = await fx.makeShop({ customerIntelligence: false, orderConfidenceMode: 'off' });
        const owner = await fx.makeMember(shop, 'owner');
        await request(app)
            .patch(`/api/shop/${shop.id}`)
            .set(auth(owner, shop))
            .send({ settings: { pilot_features: { customer_intelligence: true, order_confidence_mode: 'off' } } });
        const flags = await ShopPilotFeatures.findByPk(shop.id);
        expect(flags).toMatchObject({ customer_intelligence: false, order_confidence_mode: 'off' });
    });

    test('only a SUPER_ADMIN can change them, and every change is audited', async () => {
        const shop = await fx.makeShop({ customerIntelligence: false, orderConfidenceMode: 'off' });
        const owner = await fx.makeMember(shop, 'owner');
        const superAdmin = await fx.makeMember(null, 'none', { platformRole: 'SUPER_ADMIN' });
        const url = `/api/admin/shops/${shop.id}/pilot-features`;

        expect((await request(app).patch(url).set(auth(owner, shop)).send({ customer_intelligence: true })).status).toBe(403);
        const bad = await request(app).patch(url).set(auth(superAdmin, null)).send({ order_confidence_mode: 'sometimes' });
        expect(bad.status).toBe(400);
        const ok = await request(app).patch(url).set(auth(superAdmin, null))
            .send({ customer_intelligence: true, order_confidence_mode: 'shadow', order_confidence_config: { high_value_cod_threshold: 8000 } });
        expect(ok.status).toBe(200);
        expect(ok.body.data).toMatchObject({
            customer_intelligence: true, order_confidence_mode: 'shadow',
            order_confidence_config: { high_value_cod_threshold: 8000, address_min_length: 15 },
        });
        const audit = await AuditLog.findOne({ where: { shop_id: shop.id, action: 'admin:pilot_features_update' } });
        expect(audit.user_id).toBe(superAdmin.id);
        expect(audit.old_values).toMatchObject({ order_confidence_mode: 'off' });
        expect(audit.new_values).toMatchObject({ order_confidence_mode: 'shadow' });
    });

    // Last in the file on purpose: it switches every shop off.
    test('the global kill switch turns every shop back to pre-pilot behaviour', async () => {
        const shop = await fx.makeShop({ customerIntelligence: true, orderConfidenceMode: 'enforce' });
        const owner = await fx.makeMember(shop, 'owner');
        const superAdmin = await fx.makeMember(null, 'none', { platformRole: 'SUPER_ADMIN' });
        expect((await request(app).post('/api/admin/pilot-features/disable-all').set(auth(owner, shop))).status).toBe(403);
        const result = await request(app).post('/api/admin/pilot-features/disable-all').set(auth(superAdmin, null));
        expect(result.status).toBe(200);
        expect(result.body.data.affected).toBeGreaterThanOrEqual(1);
        expect(await ShopPilotFeatures.findByPk(shop.id)).toMatchObject({ customer_intelligence: false, order_confidence_mode: 'off' });
    });
});
