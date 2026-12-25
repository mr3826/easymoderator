'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Regression guards for the "no side effects / scanners ignore imported rows"
 * contract. Behavioural coverage for the import transaction, webhook dedupe/
 * replay, projection and window clocks lives in their focused suites; these
 * assertions make sure no scanner or live-context query forgets the flag.
 */

const SRC = path.resolve(__dirname, '../../..');
const read = (relative) => fs.readFileSync(path.join(SRC, relative), 'utf8');

describe('history import service is isolated from live side-effect pipelines', () => {
    const service = read('modules/channel-providers/meta-history-import.service.js');

    test.each([
        'consent.service',
        'subscription.service',
        'sse-manager',
        'burst-coalescer',
        'message-worker',
        'merchant-notification',
        'meta-webhook-events.handler',
        'conversation.service',
        'order-flow',
        'analytics',
    ])('never imports %s', (needle) => {
        expect(service).not.toContain(`require('${needle}`);
        expect(service).not.toMatch(new RegExp(`require\\([^)]*${needle.replace('.', '\\.')}`));
    });

    test('never calls storeIncomingMessage or emit/usage/dispatch helpers', () => {
        const code = service
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
        expect(code).not.toMatch(/storeIncomingMessage\s*\(/);
        expect(code).not.toContain('sseManager');
        expect(code).not.toMatch(/trackUsage\s*\(/);
        expect(code).not.toMatch(/scheduleBurstFlush\s*\(/);
        expect(code).not.toMatch(/recordInbound\s*\(/);
    });
});

describe('AI/order/live context excludes imported messages', () => {
    test.each([
        ['modules/conversation/conversation-history.projection.js', /is_history_import/],
        ['modules/conversation/conversation-state-standalone.service.js', /is_history_import: false/],
        ['jobs/burst-coalescer.js', /is_history_import: false/],
        ['jobs/message-worker.js', /is_history_import: false/],
        ['modules/conversation/conversation.service.js', /is_history_import: false/],
    ])('%s filters imported rows', (file, pattern) => {
        expect(read(file)).toMatch(pattern);
    });
});

describe('scheduled jobs and scanners ignore imported rows', () => {
    test.each([
        ['jobs/customer-waiting-notifier.js', 2],
        ['modules/customer-intelligence/opportunity.service.js', 1],
        ['modules/inbox/inbox-needs-reply.service.js', 1],
        ['modules/mobile/attention.service.js', 1],
        ['modules/mobile/mobile-inbox.controller.js', 1],
        ['modules/admin/admin.service.js', 1],
    ])('%s has %i imported-row exclusions', (file, minCount) => {
        const text = read(file);
        const matches = text.match(/is_history_import: false/g) || [];
        expect(matches.length).toBeGreaterThanOrEqual(minCount);
    });

    test('daily summary, gap suggester and confidence snapshot do not scan Message/Conversation rows', () => {
        // These jobs operate on orders, AI-only knowledge gaps and AI shadow
        // meter events respectively; imported rows never enter those tables
        // through the import path (no order/gap/shadow writes).
        for (const file of [
            'jobs/daily-sales-summary-notifier.js',
            'jobs/gap-suggester.job.js',
            'jobs/confidence-qualification-snapshot.job.js',
        ]) {
            const text = read(file);
            expect(text).not.toMatch(/Message\.(find|count)/);
            expect(text).not.toMatch(/Conversation\.(find|count)/);
        }
    });
});
