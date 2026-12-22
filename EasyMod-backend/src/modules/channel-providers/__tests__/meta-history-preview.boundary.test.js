'use strict';

/**
 * M2-06 — static import-boundary guard for the read-only history preview.
 *
 * The adapter module graph (meta-history-preview.service.js + the
 * MetaMessengerProvider.previewHistory adapter method) must stay a pure read:
 * it may import the provider registry, the local customer read model, AppError
 * and standard crypto/sequelize helpers only. None of the ingestion, queue,
 * SSE, AI, billing, order, notification, subscription or send modules may be
 * reachable from it.
 */

const fs = require('fs');
const path = require('path');

const SERVICE_PATH = path.resolve(__dirname, '..', 'meta-history-preview.service.js');
const PROVIDER_PATH = path.resolve(__dirname, '..', 'providers', 'MetaMessengerProvider.js');

const ALLOWED_SERVICE_REQUIRES = [
    'crypto',
    'sequelize',
    '../../utils/AppError',
    './provider.registry',
    '../customer/customer.entity',
];

const FORBIDDEN_SERVICE_MODULES = [
    'obsidian',
    'message-queue',
    'message-worker',
    'meta-webhook-events.handler',
    'meta-webhook-gdpr.handler',
    'conversation.service',
    'conversation.entity',
    'message.entity',
    'customer.service',
    'customer.entity.write',
    'meta-channel.service',
    'sse-bus',
    'sse-manager',
    'llm.service',
    'gemini',
    'openai',
    'order.service',
    'payment',
    'subscription.service',
    'notification',
    'meta-channel-consent-event.entity',
];

function extractRequires(source) {
    const specifiers = [];
    const pattern = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let match = pattern.exec(source);
    while (match) {
        specifiers.push(match[1]);
        match = pattern.exec(source);
    }
    return specifiers;
}

describe('M2-06 static import boundary — history preview adapter', () => {
    const serviceSource = fs.readFileSync(SERVICE_PATH, 'utf8');
    const providerSource = fs.readFileSync(PROVIDER_PATH, 'utf8');

    test('service requires only the read-only allowlist', () => {
        const requires = extractRequires(serviceSource);
        expect(requires.length).toBeGreaterThan(0);
        for (const specifier of requires) {
            expect(ALLOWED_SERVICE_REQUIRES).toContain(specifier);
            expect(FORBIDDEN_SERVICE_MODULES.some((forbidden) => specifier.includes(forbidden))).toBe(false);
        }
        // The lazy local-customer read lookup is the only customer module.
        expect(requires.filter((specifier) => specifier.includes('customer'))).toEqual(['../customer/customer.entity']);
    });

    test.each([
        'messageQueue',
        'dispatchMessageJob',
        'storeIncomingMessage',
        'recordReceipt',
        'processInboundConsent',
        'handleMessagingOptin',
        'sse-bus',
        'sse-manager',
        'conversation.service',
        'conversation.entity',
        'message.entity',
        'order.service',
        'subscription.service',
        'notification.service',
        'llm.service',
        'sendMessage',
        'trackUsage',
        'unreadCount',
        'automation_mode',
        'dispatchMessageJob',
        '/me/messages',
    ])('service source never references write/side-effect identifier %s', (identifier) => {
        expect(serviceSource).not.toContain(identifier);
    });

    test('MetaMessengerProvider.previewHistory only performs read-only GET requests', () => {
        const start = providerSource.indexOf('async previewHistory(');
        const end = providerSource.indexOf('async refreshAssetToken(', start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const body = providerSource.slice(start, end);

        expect(body).toMatch(/axios\.get\(/);
        for (const forbidden of [
            'axios.post', 'axios.put', 'axios.delete', 'axios.patch',
            'sendMessage', 'messageQueue', 'dispatchMessageJob', 'storeIncomingMessage',
            'Conversation.create', 'Message.create', 'Customer.create', 'Customer.findOrCreate',
            'sseBus', 'sseManager', 'trackUsage', 'createOrder', '/me/messages',
        ]) {
            expect(body).not.toContain(forbidden);
        }
        // Only the two documented read edges are requested.
        expect(body).toContain('/conversations');
        expect(body).toContain('/messages');
    });
});
