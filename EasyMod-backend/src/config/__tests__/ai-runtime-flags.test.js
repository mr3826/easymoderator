'use strict';

process.env.NODE_ENV = 'test';

const {
    isRuntimeFlagEnabled,
    isDomainAgentActionEnabled,
    MUTATING_ACTION_FLAGS,
} = require('../ai-runtime-flags');
const { MUTATING_ACTION_TYPES } = require('../../modules/ai/contracts/action.contract');

const withEnv = (vars, fn) => {
    const saved = {};
    for (const key of Object.keys(vars)) {
        saved[key] = process.env[key];
        if (vars[key] === undefined) delete process.env[key];
        else process.env[key] = vars[key];
    }
    try {
        return fn();
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

describe('AI runtime flags', () => {
    test('every mutating action type has an explicit kill-switch flag', () => {
        for (const actionType of MUTATING_ACTION_TYPES) {
            expect(MUTATING_ACTION_FLAGS[actionType]).toEqual(expect.any(String));
        }
    });

    test('production defaults deny every mutating action while the parent is on', () => {
        withEnv({ NODE_ENV: 'production', DOMAIN_AGENT_RUNTIME_ENABLED: 'true' }, () => {
            for (const actionType of MUTATING_ACTION_TYPES) {
                expect(isDomainAgentActionEnabled(actionType)).toBe(false);
            }
            expect(isRuntimeFlagEnabled('AI_ANYTHING')).toBe(false);
        });
    });

    test('unknown action types fail closed', () => {
        withEnv({
            NODE_ENV: 'production',
            DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
            AI_ORDER_MUTATIONS_ENABLED: 'true',
        }, () => {
            expect(isDomainAgentActionEnabled('SOMETHING_NEW')).toBe(false);
            expect(isDomainAgentActionEnabled(undefined)).toBe(false);
        });
    });

    test('mapped actions open only through their own flag', () => {
        withEnv({
            DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
            AI_COURIER_BOOKING_ENABLED: 'false',
        }, () => {
            expect(isDomainAgentActionEnabled('BOOK_COURIER')).toBe(false);
            expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(true);
        });
    });

    test('read types ride the parent flag only', () => {
        withEnv({ DOMAIN_AGENT_RUNTIME_ENABLED: 'true' }, () => {
            expect(isDomainAgentActionEnabled('READ_PRODUCT')).toBe(true);
        });
        withEnv({ DOMAIN_AGENT_RUNTIME_ENABLED: 'false' }, () => {
            expect(isDomainAgentActionEnabled('READ_PRODUCT')).toBe(false);
        });
    });

    // b1 (founder decision 2026-12-01): preorder-cart edits have their own
    // switch; UNSET falls back to AI_ORDER_MUTATIONS_ENABLED's EFFECTIVE value
    // so every pre-existing configuration resolves identically to before.
    describe('b1 — AI_PREORDER_CART_EDITS_ENABLED resolution', () => {
        test('EDIT_PREORDER_CART is registered as a distinct flag mapping', () => {
            expect(MUTATING_ACTION_FLAGS.EDIT_PREORDER_CART).toBe('AI_PREORDER_CART_EDITS_ENABLED');
            // Founder 2026-12-03 (§10): uncommitted-session cancel is preorder
            // teardown → rides the cart-edits flag, never CREATE_ORDER's flag.
            expect(MUTATING_ACTION_FLAGS.CANCEL_ORDER_SESSION).toBe('AI_PREORDER_CART_EDITS_ENABLED');
            expect(MUTATING_ACTION_FLAGS.CREATE_ORDER).toBe('AI_ORDER_MUTATIONS_ENABLED');
        });

        test('unset cart flag falls back to the mutations flag (migration-of-meaning)', () => {
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: undefined,
                AI_ORDER_MUTATIONS_ENABLED: 'false',
            }, () => {
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
                expect(isDomainAgentActionEnabled('CANCEL_ORDER_SESSION')).toBe(false);
            });
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: undefined,
                AI_ORDER_MUTATIONS_ENABLED: 'true',
            }, () => {
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(true);
                expect(isDomainAgentActionEnabled('CANCEL_ORDER_SESSION')).toBe(true);
            });
        });

        test('explicit true separates cart prep from order creation (the founder scenario)', () => {
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: 'true',
                AI_ORDER_MUTATIONS_ENABLED: 'false',
            }, () => {
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(true);
                expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(false);
                // §10 remap: the customer may abandon an UNCOMMITTED checkout
                // under cart-only posture; committed-order creation stays denied.
                expect(isDomainAgentActionEnabled('CANCEL_ORDER_SESSION')).toBe(true);
            });
        });

        test('explicit false keeps cart edits off even when order mutations are on', () => {
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: 'false',
                AI_ORDER_MUTATIONS_ENABLED: 'true',
            }, () => {
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
                expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(true);
                // Explicit cart-edits OFF also denies session cancel (§10 remap):
                // the split is deliberate, the unset fallback is the compat path.
                expect(isDomainAgentActionEnabled('CANCEL_ORDER_SESSION')).toBe(false);
            });
        });

        // Founder §3: an EXPLICIT but malformed dedicated value must fail
        // CLOSED, not fall through to the legacy flag. This is the case the
        // pre-fix resolver got wrong: in production, 'yes' fell back to
        // AI_ORDER_MUTATIONS_ENABLED and, when that was 'true', WRONGLY
        // enabled cart edits. Only an ABSENT variable may use the fallback.
        test('malformed cart value fails closed even when legacy order mutations are enabled', () => {
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: 'yes',
                AI_ORDER_MUTATIONS_ENABLED: 'true',
            }, () => {
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
                expect(isDomainAgentActionEnabled('CANCEL_ORDER_SESSION')).toBe(false);
                // the malformed cart value must not bleed into order creation
                expect(isDomainAgentActionEnabled('CREATE_ORDER')).toBe(true);
            });
        });

        test('unset cart flag keeps the approved compatibility fallback (contrast with malformed)', () => {
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'true',
                AI_PREORDER_CART_EDITS_ENABLED: undefined,
                AI_ORDER_MUTATIONS_ENABLED: 'true',
            }, () => {
                // ABSENT, not malformed -> legacy fallback applies -> on
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(true);
            });
        });

        test('parent runtime flag still dominates an explicit cart true', () => {
            withEnv({
                NODE_ENV: 'production',
                DOMAIN_AGENT_RUNTIME_ENABLED: 'false',
                AI_PREORDER_CART_EDITS_ENABLED: 'true',
                AI_ORDER_MUTATIONS_ENABLED: 'false',
            }, () => {
                expect(isDomainAgentActionEnabled('EDIT_PREORDER_CART')).toBe(false);
            });
        });
    });
});
