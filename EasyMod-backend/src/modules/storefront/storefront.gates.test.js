'use strict';

const { createStorefrontGate } = require('./storefront.gates');

describe('Storefront feature and add-on gate', () => {
    test('requires the storefront pilot flag and enabled STOREFRONT add-on', async () => {
        const getPilotFeatures = jest.fn().mockResolvedValue({ storefront: true });
        const assertAddonEnabled = jest.fn().mockResolvedValue(true);
        const getShopState = jest.fn().mockResolvedValue({
            shop: { is_active: true },
            subscription: { status: 'active' },
        });
        const gate = createStorefrontGate({ getPilotFeatures, assertAddonEnabled, getShopState });

        await expect(gate('shop-a')).resolves.toBeUndefined();

        expect(getPilotFeatures).toHaveBeenCalledWith('shop-a');
        expect(getShopState).toHaveBeenCalledWith('shop-a');
        expect(assertAddonEnabled).toHaveBeenCalledWith('shop-a', 'STOREFRONT');
    });

    test('fails closed when the storefront pilot flag is off', async () => {
        const assertAddonEnabled = jest.fn();
        const gate = createStorefrontGate({
            getPilotFeatures: jest.fn().mockResolvedValue({ storefront: false }),
            assertAddonEnabled,
            getShopState: jest.fn(),
        });

        await expect(gate('shop-a')).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        expect(assertAddonEnabled).not.toHaveBeenCalled();
    });

    test('maps a disabled add-on to the storefront public availability contract', async () => {
        const gate = createStorefrontGate({
            getPilotFeatures: jest.fn().mockResolvedValue({ storefront: true }),
            assertAddonEnabled: jest.fn().mockRejectedValue(Object.assign(new Error('disabled'), {
                status: 404,
                code: 'ADDON_NOT_AVAILABLE',
            })),
            getShopState: jest.fn().mockResolvedValue({ shop: { is_active: true }, subscription: { status: 'active' } }),
        });

        await expect(gate('shop-a')).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
    });

    test('maps the ADDON_DISABLED convention to the same 404 availability contract', async () => {
        const gate = createStorefrontGate({
            getPilotFeatures: jest.fn().mockResolvedValue({ storefront: true }),
            assertAddonEnabled: jest.fn().mockRejectedValue(Object.assign(new Error('disabled'), {
                status: 404,
                code: 'ADDON_DISABLED',
            })),
            getShopState: jest.fn().mockResolvedValue({ shop: { is_active: true }, subscription: { status: 'active' } }),
        });

        await expect(gate('shop-a')).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
    });

    test('maps an add-on gate failure to the wrapped 503 gate-unavailable contract', async () => {
        const gate = createStorefrontGate({
            getPilotFeatures: jest.fn().mockResolvedValue({ storefront: true }),
            assertAddonEnabled: jest.fn().mockRejectedValue(Object.assign(new Error('db down'), {
                status: 503,
                code: 'ADDON_GATE_UNAVAILABLE',
            })),
            getShopState: jest.fn().mockResolvedValue({ shop: { is_active: true }, subscription: { status: 'active' } }),
        });

        await expect(gate('shop-a')).rejects.toMatchObject({ status: 503, code: 'STOREFRONT_GATE_UNAVAILABLE' });
    });

    test('wraps a strict pilot-features read failure in the 503 gate-unavailable contract', async () => {
        const gate = createStorefrontGate({
            getPilotFeaturesStrict: jest.fn().mockRejectedValue(Object.assign(new Error('pilot unavailable'), {
                status: 503,
                code: 'PILOT_FEATURES_UNAVAILABLE',
            })),
            assertAddonEnabled: jest.fn(),
            getShopState: jest.fn(),
        });

        // The upstream PILOT_FEATURES_UNAVAILABLE code must never leak to the
        // public storefront surface.
        await expect(gate('shop-a')).rejects.toMatchObject({ status: 503, code: 'STOREFRONT_GATE_UNAVAILABLE' });
    });

    test('rejects an inactive shop or non-standing subscription before checking the add-on', async () => {
        const assertAddonEnabled = jest.fn();
        const gate = createStorefrontGate({
            getPilotFeatures: jest.fn().mockResolvedValue({ storefront: true }),
            assertAddonEnabled,
            getShopState: jest.fn().mockResolvedValue({
                shop: { is_active: false },
                subscription: { status: 'suspended' },
            }),
        });

        await expect(gate('shop-a')).rejects.toMatchObject({ status: 404, code: 'STOREFRONT_UNAVAILABLE' });
        expect(assertAddonEnabled).not.toHaveBeenCalled();
    });
});
