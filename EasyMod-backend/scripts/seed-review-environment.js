#!/usr/bin/env node
'use strict';

/**
 * Synthetic seed for an ISOLATED Meta App Review reviewer environment.
 *
 * Reuses the deterministic `runMetaReviewMerchantSeed` fixture (synthetic
 * merchant account, tenant, shop, zero-rated subscription, five products) with
 * explicit isolation guards:
 *   - refuses to run unless META_REVIEW_ENVIRONMENT=isolated
 *   - requires META_REVIEW_SEED_CONFIRMATION=ISOLATED-REVIEW-SEED
 *   - requires an explicit META_REVIEW_EXPECTED_DB_NAME that is not a
 *     production database name, and verifies current_database() matches
 *   - requires META_REVIEW_MERCHANT_PASSWORD (never defaulted)
 *
 * No production data, tokens or auth bypass are created: the review merchant
 * signs in with the normal password flow and the seed creates no Meta channel
 * and no customer conversations.
 *
 * Usage (inside the isolated reviewer backend container only):
 *   META_REVIEW_ENVIRONMENT=isolated \
 *   META_REVIEW_SEED_CONFIRMATION=ISOLATED-REVIEW-SEED \
 *   META_REVIEW_EXPECTED_DB_NAME=easymod_review \
 *   META_REVIEW_MERCHANT_PASSWORD=<secret from private channel> \
 *   node scripts/seed-review-environment.js
 */

const REQUIRED_CONFIRMATION = 'ISOLATED-REVIEW-SEED';
const ISOLATED_ENVIRONMENT = 'isolated';
const PRODUCTION_DB_NAMES = new Set(['easymod_prod', 'easymod_production', 'easymod']);

function validateIsolatedSeedEnv(env = process.env) {
    const errors = [];
    if (String(env.META_REVIEW_ENVIRONMENT || '') !== ISOLATED_ENVIRONMENT) {
        errors.push('META_REVIEW_ENVIRONMENT=isolated is required');
    }
    if (String(env.META_REVIEW_SEED_CONFIRMATION || '') !== REQUIRED_CONFIRMATION) {
        errors.push(`META_REVIEW_SEED_CONFIRMATION=${REQUIRED_CONFIRMATION} is required`);
    }
    if (typeof env.META_REVIEW_MERCHANT_PASSWORD !== 'string' || env.META_REVIEW_MERCHANT_PASSWORD.length === 0) {
        errors.push('META_REVIEW_MERCHANT_PASSWORD is required');
    }
    const expectedDb = String(env.META_REVIEW_EXPECTED_DB_NAME || '').trim();
    if (!expectedDb) {
        errors.push('META_REVIEW_EXPECTED_DB_NAME is required');
    } else if (PRODUCTION_DB_NAMES.has(expectedDb.toLowerCase())) {
        errors.push('META_REVIEW_EXPECTED_DB_NAME must name an isolated database, not production');
    }
    return errors;
}

async function runIsolatedSeed({ env = process.env, sequelize, runSeed }) {
    const errors = validateIsolatedSeedEnv(env);
    if (errors.length > 0) {
        throw Object.assign(new Error(errors.join('; ')), { code: 'REVIEW_SEED_CONFIG_INVALID' });
    }
    const expectedDb = env.META_REVIEW_EXPECTED_DB_NAME.trim();
    const [rows] = await sequelize.query('SELECT current_database() AS database_name');
    if (rows?.[0]?.database_name !== expectedDb) {
        throw Object.assign(new Error('Review seed refused an unexpected database'), { code: 'REVIEW_SEED_DB_MISMATCH' });
    }
    return runSeed({ env });
}

const main = async () => {
    require('dotenv').config();
    const env = process.env;
    const errors = validateIsolatedSeedEnv(env);
    if (errors.length > 0) {
        throw Object.assign(new Error(errors.join('; ')), { code: 'REVIEW_SEED_CONFIG_INVALID' });
    }
    const { sequelize } = require('../src/utils/database/database-setup');
    const entities = require('../src/modules/entities');
    const { hashPassword, comparePassword } = require('../src/utils/password.util');
    const { safeFetchMedia } = require('../src/utils/safe-media-fetch');
    const media = require('../src/modules/product/product-media.service');
    const { embedProduct } = require('../src/modules/product/product-embedding.service');
    const { searchForOrder } = require('../src/modules/product/product-search.service');
    const cacheService = require('../src/utils/cache.service');
    const { runMetaReviewMerchantSeed } = require('../src/scripts/seed-meta-review-merchant');

    try {
        const result = await runIsolatedSeed({
            env,
            sequelize,
            runSeed: async () => runMetaReviewMerchantSeed({
                sequelize,
                entities,
                password: env.META_REVIEW_MERCHANT_PASSWORD,
                hashPassword,
                comparePassword,
                safeFetchMedia,
                storeProductImage: media.storeProductImage,
                removeUnreferencedProductMedia: media.removeUnreferencedProductMedia,
                getProductMediaPaths: media.getProductMediaPaths,
                uploadRoot: require('../src/utils/image-upload.service').UPLOAD_ROOT,
                embedProduct,
                searchForOrder,
                clearShopCache: (shopId) => cacheService.clearForShop(shopId),
                invalidateUserCache: (userId) => Promise.all([
                    cacheService.delete(`user:${userId}:token_version`),
                    cacheService.delete(`user:${userId}:platform_role`),
                ]),
                env,
            }),
        });
        console.log('REVIEW_ENV_SEED=PASS');
        console.log(`REVIEW_ENV_DATABASE=${env.META_REVIEW_EXPECTED_DB_NAME.trim()}`);
        console.log(`ACCOUNT_CREATED=${result.accountCreated ? 'YES' : 'RECONCILED'}`);
        console.log(`BUSINESS_CREATED=${result.businessCreated ? 'YES' : 'RECONCILED'}`);
        console.log(`PRODUCT_COUNT=${result.productCount}`);
        console.log('META_PAGE_CONNECTED=NO');
        console.log('META_DATA_SEEDED=NO');
        console.log('AUTH_BYPASS=NO');
    } finally {
        await sequelize.close().catch(() => {});
    }
};

if (require.main === module) {
    main().catch((error) => {
        console.error('REVIEW_ENV_SEED=FAIL');
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    REQUIRED_CONFIRMATION,
    ISOLATED_ENVIRONMENT,
    PRODUCTION_DB_NAMES,
    validateIsolatedSeedEnv,
    runIsolatedSeed,
};
