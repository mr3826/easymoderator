'use strict';

const mockShop = { findByPk: jest.fn() };
jest.mock('../../entities', () => ({ Shop: mockShop }));

const deliveryZones = require('../delivery-zones.service');

describe('shared delivery zone pricing', () => {
    beforeEach(() => jest.clearAllMocks());

    test('reads the merchant area_pricing settings as the charge authority', async () => {
        mockShop.findByPk.mockResolvedValue({
            id: 'shop-a',
            settings: { delivery: { area_pricing: [
                { zone: 'inside_dhaka', charge: 50 },
                { zone: 'outside_dhaka', charge: 130 },
            ], default_delivery_charge: 70 } },
        });

        const { zones, defaultCharge } = await deliveryZones.getShopZoneCharges('shop-a');
        expect(zones).toEqual([
            { zone: 'inside_dhaka', charge: 50 },
            { zone: 'outside_dhaka', charge: 130 },
        ]);
        expect(defaultCharge).toBe(70);
    });

    test('falls back to documented defaults when unconfigured', async () => {
        mockShop.findByPk.mockResolvedValue({ id: 'shop-b', settings: {} });

        const { zones, defaultCharge } = await deliveryZones.getShopZoneCharges('shop-b');
        expect(defaultCharge).toBeNull();
        expect(zones.map((zone) => zone.charge)).toEqual([60, 80, 120]);
    });

    test('locks the shop row when resolving charges inside a checkout transaction', async () => {
        const transaction = { LOCK: { SHARE: 'SHARE', UPDATE: 'UPDATE' } };
        mockShop.findByPk.mockResolvedValue({ id: 'shop-a', settings: {} });

        await deliveryZones.getShopZoneCharges('shop-a', { transaction });

        expect(mockShop.findByPk).toHaveBeenCalledWith('shop-a', expect.objectContaining({
            transaction,
            lock: 'SHARE',
        }));
    });

    test('detects Bangla and English addresses with specificity over the word Dhaka', () => {
        const zones = deliveryZones.ZONE_KEYS.map((zone) => ({ zone, charge: { inside_dhaka: 60, sub_dhaka: 80, outside_dhaka: 120 }[zone] }));

        expect(deliveryZones.detectZoneFromAddress(
            { district: 'Dhaka', area: 'মিরপুর' }, zones,
        )?.zone).toBe('inside_dhaka');
        expect(deliveryZones.detectZoneFromAddress(
            { district: 'Dhaka', area: 'Narsingdi' }, zones,
        )?.zone).toBe('outside_dhaka');
        expect(deliveryZones.detectZoneFromAddress(
            { district: 'Chattogram', street_address: 'Agrabad' }, zones,
        )?.zone).toBe('outside_dhaka');
        // Unknown area → null; the caller must fall back, never invent.
        expect(deliveryZones.detectZoneFromAddress({ district: 'Nowapara' }, zones)).toBeNull();
        // A zone the shop did not configure is never chosen.
        expect(deliveryZones.detectZoneFromAddress(
            { area: 'Savar' }, [{ zone: 'outside_dhaka', charge: 120 }],
        )).toBeNull();
    });

    test('resolution precedence: flat override, zone, default, fail-safe fallback', () => {
        const ctx = {
            zones: [{ zone: 'inside_dhaka', charge: 60 }, { zone: 'outside_dhaka', charge: 120 }],
            defaultCharge: 90,
        };

        expect(deliveryZones.resolveDeliveryCharge({ area: 'Mirpur' }, ctx, 40))
            .toEqual({ charge: 40, zone: null, source: 'flat' });
        expect(deliveryZones.resolveDeliveryCharge({ area: 'Mirpur' }, ctx, null))
            .toEqual({ charge: 60, zone: 'inside_dhaka', source: 'zone' });
        expect(deliveryZones.resolveDeliveryCharge({ area: 'Unknownplace' }, ctx, null))
            .toEqual({ charge: 90, zone: null, source: 'default' });
        expect(deliveryZones.resolveDeliveryCharge({ area: 'Unknownplace' }, { ...ctx, defaultCharge: null }, null))
            .toEqual({ charge: 120, zone: 'outside_dhaka', source: 'fallback_outside' });
    });

    test('a deliberate zero flat fee is honored (free delivery exists)', () => {
        expect(deliveryZones.resolveDeliveryCharge({ area: 'Mirpur' }, { zones: [], defaultCharge: null }, 0))
            .toEqual({ charge: 0, zone: null, source: 'flat' });
    });
});
