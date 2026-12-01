'use strict';

/**
 * Activation-readiness §1: the commerce kill-switches must be OPERATOR-
 * CONFIGURABLE through the release pipeline — repository variables flow into
 * the trusted env-render step and therefore into the deployed backend/worker
 * environment. Without these mappings the renderer can only ever emit
 * 'false', activation requires a host hand-edit, and the next release
 * silently overwrites it (the failure mode the founder directive forbids).
 *
 * Pinned here (unit lane, blocking) so a future workflow edit cannot drop the
 * wiring without failing CI.
 */

const fs = require('fs');
const path = require('path');

const wf = fs.readFileSync(
    path.resolve(__dirname, '../../../.github/workflows/ci-cd.yml'), 'utf8');
const lines = wf.split(/\r?\n/);

const FLAGS = [
    'DOMAIN_AGENT_RUNTIME_ENABLED',
    'AI_ORDER_MUTATIONS_ENABLED',
    'AI_PREORDER_CART_EDITS_ENABLED',
    'AI_COURIER_BOOKING_ENABLED',
    'AI_PAYMENT_ACCEPTANCE_ENABLED',
    'AI_SUPPORT_CASE_ENABLED',
];

// Split the file into step blocks: a step starts at an 8-space "- " item (or
// its first key) and ends at the next 8-space "- " / 6-space key. GitHub step
// keys (env:, run:, uses:) may appear in ANY order, so the whole block is the
// unit of analysis, not lines after `run:`.
const stepBlocks = () => {
    const blocks = [];
    let cur = null;
    for (const l of lines) {
        const isStepStart = /^      - /.test(l);
        if (isStepStart) {
            if (cur) blocks.push(cur);
            cur = l;
        } else if (cur !== null && !/^\s{6}\S/.test(l)) {
            cur += '\n' + l;
        } else if (cur !== null && /^\s{6}\S/.test(l) && !/^\s{8}/.test(l)) {
            blocks.push(cur);
            cur = null;
        } else if (cur !== null) {
            cur += '\n' + l;
        }
    }
    if (cur) blocks.push(cur);
    return blocks.filter((b) => /render-production-env\.js/.test(b) && !/node --check/.test(b));
};

describe('§1 commerce-flag wiring: repository variables -> trusted env render', () => {
    test('workflow has >=2 env-fed production-env render steps (deploy + probe)', () => {
        expect(stepBlocks().length).toBeGreaterThanOrEqual(2);
    });

    test('every render step maps all six commerce flags from repository variables with default false', () => {
        for (const block of stepBlocks()) {
            for (const flag of FLAGS) {
                const re = new RegExp(`^\\s*${flag}: \\$\\{\\{ vars\\.${flag} \\|\\| 'false' \\}\\}\\s*$`, 'm');
                // eslint-disable-next-line no-console
                expect({ flag, present: re.test(block) }).toEqual({ flag, present: true });
            }
        }
    });

    test('defaults are off: no commerce-flag mapping may default to true', () => {
        for (const block of stepBlocks()) {
            for (const flag of FLAGS) {
                expect(block).not.toMatch(new RegExp(`${flag}:.*\\|\\|\\s*'true'`));
            }
        }
    });
});
