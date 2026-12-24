'use strict';

const {
    validateIsolatedSeedEnv,
    runIsolatedSeed,
    REQUIRED_CONFIRMATION,
} = require('../seed-review-environment');

const VALID_ENV = {
    META_REVIEW_ENVIRONMENT: 'isolated',
    META_REVIEW_SEED_CONFIRMATION: REQUIRED_CONFIRMATION,
    META_REVIEW_EXPECTED_DB_NAME: 'easymod_review',
    META_REVIEW_MERCHANT_PASSWORD: 'test-only-review-password',
};

describe('seed-review-environment isolation guards', () => {
    test('accepts a complete isolated environment configuration', () => {
        expect(validateIsolatedSeedEnv(VALID_ENV)).toEqual([]);
    });

    test('requires explicit isolated marker, confirmation and password', () => {
        expect(validateIsolatedSeedEnv({ ...VALID_ENV, META_REVIEW_ENVIRONMENT: 'production' }))
            .toContain('META_REVIEW_ENVIRONMENT=isolated is required');
        expect(validateIsolatedSeedEnv({ ...VALID_ENV, META_REVIEW_SEED_CONFIRMATION: '' }))
            .toContain(`META_REVIEW_SEED_CONFIRMATION=${REQUIRED_CONFIRMATION} is required`);
        expect(validateIsolatedSeedEnv({ ...VALID_ENV, META_REVIEW_MERCHANT_PASSWORD: '' }))
            .toContain('META_REVIEW_MERCHANT_PASSWORD is required');
    });

    test('requires an explicit isolated database name and rejects production database names', () => {
        expect(validateIsolatedSeedEnv({ ...VALID_ENV, META_REVIEW_EXPECTED_DB_NAME: '' }))
            .toContain('META_REVIEW_EXPECTED_DB_NAME is required');
        for (const productionName of ['easymod_prod', 'easyMod_Production', 'easymod']) {
            expect(validateIsolatedSeedEnv({ ...VALID_ENV, META_REVIEW_EXPECTED_DB_NAME: productionName }))
                .toContain('META_REVIEW_EXPECTED_DB_NAME must name an isolated database, not production');
        }
    });

    test('refuses a mismatched database before running the seed', async () => {
        const runSeed = jest.fn();
        const sequelize = {
            query: jest.fn().mockResolvedValue([[{ database_name: 'some_other_db' }]]),
        };
        await expect(runIsolatedSeed({ env: VALID_ENV, sequelize, runSeed }))
            .rejects.toMatchObject({ code: 'REVIEW_SEED_DB_MISMATCH' });
        expect(sequelize.query).toHaveBeenCalledWith('SELECT current_database() AS database_name');
        expect(runSeed).not.toHaveBeenCalled();
    });

    test('runs the existing deterministic seed runner only after all guards pass', async () => {
        const runSeed = jest.fn().mockResolvedValue({ productCount: 5 });
        const sequelize = {
            query: jest.fn().mockResolvedValue([[{ database_name: 'easymod_review' }]]),
        };
        const result = await runIsolatedSeed({ env: VALID_ENV, sequelize, runSeed });
        expect(result).toEqual({ productCount: 5 });
        expect(runSeed).toHaveBeenCalledTimes(1);
    });

    test('invalid config never touches the database', async () => {
        const runSeed = jest.fn();
        const sequelize = { query: jest.fn() };
        await expect(runIsolatedSeed({
            env: { ...VALID_ENV, META_REVIEW_ENVIRONMENT: 'production' },
            sequelize,
            runSeed,
        })).rejects.toMatchObject({ code: 'REVIEW_SEED_CONFIG_INVALID' });
        expect(sequelize.query).not.toHaveBeenCalled();
        expect(runSeed).not.toHaveBeenCalled();
    });
});
