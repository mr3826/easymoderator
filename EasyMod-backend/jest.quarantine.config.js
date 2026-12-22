/**
 * Jest config for the quarantine suite: tracked tests that are real but not yet
 * repaired.
 *
 * These do NOT count as coverage. The point of running them under their own
 * command is that "what is broken, and why" is one command away rather than an
 * invisible line in an ignore array — which is exactly how 18 test files went
 * unnoticed for months.
 *
 * Membership, causes and repairs are in tests/quarantine.json, which
 * jest.config.js also reads so a file can never be in both suites.
 *
 * When the registry is empty there is nothing to discover; scripts/run-quarantine.js
 * prints "0 quarantined" and exits cleanly without invoking Jest.
 */
const quarantined = require('./tests/quarantine.json').files.map((f) => f.file);

module.exports = {
    testEnvironment: 'node',
    rootDir: __dirname,
    // Keep testMatch a non-empty valid pattern even when the registry is empty so
    // `jest --listTests --config jest.quarantine.config.js` can answer "zero files".
    testMatch: quarantined.length > 0
        ? quarantined.map((f) => `<rootDir>/${f}`)
        : ['<rootDir>/tests/.quarantine-empty/**/*.test.js'],
    testPathIgnorePatterns: ['/node_modules/'],
    // Same stubs as the unit gate, so a repaired file behaves identically the
    // moment it is moved out of quarantine.
    moduleNameMapper: {
        '^src/(.*)$': '<rootDir>/src/$1',
        '.*/jobs/message-queue$': '<rootDir>/tests/__mocks__/message-queue.js',
    },
    collectCoverage: false,
    testTimeout: 30000,
};
