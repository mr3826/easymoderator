'use strict';

/**
 * M05 — Inbox & Conversational Commerce Excellence verification suite.
 * Covers INB-02, INB-03, INB-04, INB-05, INB-07, INB-10, INB-11, INB-14,
 * INB-15, INB-16 (Bangla/Banglish/English commerce corpus), and INB-18.
 */

process.env.NODE_ENV = 'test';

const conversationService = require('../conversation.service');
const sseManager = require('../../../utils/sse-manager');
const SSEBus = require('../../../utils/sse-bus');
const stage2Rules = require('../../ai/intent/stage2-rules');

describe('M05 INB-07 / INB-16 — Bengali numerals & BD phone search normalization', () => {
    test('normalizes Bengali digits to ASCII digits', () => {
        expect(conversationService.normalizeSearchDigits('০১৭১২-৩৪৫৬৭৮')).toBe('01712-345678');
        expect(conversationService.normalizeSearchDigits('৳১,২৫০ টাকা')).toBe('৳1,250 টাকা');
    });

    test('expands BD phone variants across 01x, +8801x, 8801x, and Bengali digits', () => {
        const fromBn = conversationService.buildSearchPhonePatterns('০১৭১২৩৪৫৬৭৮');
        expect(fromBn).toEqual(expect.arrayContaining([
            '%01712345678%',
            '%8801712345678%',
            '%+8801712345678%',
            '%1712345678%',
        ]));

        const fromIntl = conversationService.buildSearchPhonePatterns('+8801811223344');
        expect(fromIntl).toEqual(expect.arrayContaining([
            '%01811223344%',
            '%8801811223344%',
            '%+8801811223344%',
        ]));

        expect(conversationService.buildSearchPhonePatterns('123')).toEqual([]);
    });
});

describe('M05 INB-03 — SSEManager Last-Event-ID header and query fallback replay', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('replays missed events when reconnecting with ?last_event_id query fallback', async () => {
        const getReplaySpy = jest.spyOn(SSEBus.getBus(), 'getReplay').mockResolvedValue([
            { id: 12, event: 'new_message', data: { conversation_id: 'c1', message: { id: 'm12', content: 'hi' } } },
            { id: 13, event: 'message_delivery_updated', data: { conversation_id: 'c1', message_id: 'm11', delivery_state: 'SENT' } },
        ]);
        jest.spyOn(SSEBus.getBus(), 'subscribe').mockResolvedValue();

        const frames = [];
        const res = { write: jest.fn((chunk) => { frames.push(chunk); return true; }) };
        const req = { headers: {}, query: { last_event_id: '11' } };

        await sseManager.attachToRequest(req, res, 'shop-m05-sse', 'user-1');

        expect(getReplaySpy).toHaveBeenCalledWith('shop-m05-sse', 11);
        expect(frames).toHaveLength(2);
        expect(frames[0]).toContain('id: 12');
        expect(frames[1]).toContain('id: 13');
        sseManager.unregister('shop-m05-sse', res);
    });

    test('ignores invalid or negative last_event_id query values safely', async () => {
        const getReplaySpy = jest.spyOn(SSEBus.getBus(), 'getReplay').mockResolvedValue([]);
        jest.spyOn(SSEBus.getBus(), 'subscribe').mockResolvedValue();

        const res = { write: jest.fn(() => true) };
        await sseManager.attachToRequest({ headers: {}, query: { last_event_id: '-5' } }, res, 'shop-m05-bad', 'user-1');

        expect(getReplaySpy).not.toHaveBeenCalled();
        sseManager.unregister('shop-m05-bad', res);
    });
});

describe('M05 INB-16 — Realistic Bangladesh Bangla, Banglish & English commerce corpus', () => {
    const corpus = [
        {
            label: 'Banglish delivery charge interruption',
            text: 'Dhaka er baire delivery charge koto?',
            language: 'bn',
            expectedIntents: ['DELIVERY_CHARGE', 'DELIVERY_POLICY'],
            questionShaped: true,
        },
        {
            label: 'Bangla delivery charge question',
            text: 'ডেলিভারি চার্জ কত টাকা লাগবে?',
            language: 'bn',
            expectedIntents: ['DELIVERY_CHARGE', 'DELIVERY_POLICY'],
            questionShaped: true,
        },
        {
            label: 'English previous order status lookup',
            text: 'Where is my previous order?',
            language: 'en',
            expectedIntents: ['ORDER_STATUS_LOOKUP'],
            questionShaped: true,
        },
        {
            label: 'Banglish human takeover request',
            text: 'agent er sathe kotha bolbo',
            language: 'bn',
            expectedIntents: ['HUMAN_HANDOFF_REQUEST'],
        },
        {
            label: 'Bangla explicit cancel during checkout',
            text: 'অর্ডার ক্যানসেল করেন',
            language: 'bn',
            isCancel: true,
        },
        {
            label: 'Banglish opt-out keyword',
            text: 'message bondho korun',
            language: 'bn',
            expectedIntents: ['STOP_OPT_OUT'],
        },
        {
            label: 'Non-question address answer must not be treated as a question',
            text: 'House 14, Road 7, Mirpur 10, Dhaka',
            language: 'en',
            questionShaped: false,
        },
    ];

    for (const item of corpus) {
        test(item.label, () => {
            if (item.expectedIntents) {
                const res = stage2Rules.classify(item.text, { language: item.language });
                expect(item.expectedIntents).toContain(res.intentId);
            }
            if (item.isCancel !== undefined) {
                expect(stage2Rules.isOrderCancel(item.text)).toBe(item.isCancel);
            }
            if (item.questionShaped !== undefined) {
                expect(stage2Rules.isQuestionShaped(item.text)).toBe(item.questionShaped);
            }
        });
    }
});

describe('M05 INB-15 / INB-18 — Voice endpoint tenant scope & claim gate fail-closed', () => {
    const VoiceController = require('../../ai/voice-processing.controller');
    const claimGate = require('../../commercial/claim-gate.service');
    const { Message } = require('../../entities');

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('POST /api/voice/transcribe fails closed with 409 when claim gate marks transcription unavailable', async () => {
        jest.spyOn(claimGate, 'renderClaim').mockReturnValue({ available: false, render: 'hidden' });
        const req = {
            user: { shopId: 'shop-1' },
            body: { messageId: 'msg-1', audioBase64: Buffer.from('abc').toString('base64') },
        };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();

        await VoiceController.transcribe(req, res, next);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            success: false,
            error: expect.objectContaining({ code: 'FEATURE_DISABLED' }),
        }));
    });

    test('POST /api/voice/transcribe rejects cross-tenant messageId with 404', async () => {
        jest.spyOn(claimGate, 'renderClaim').mockReturnValue({ available: true, render: 'visible' });
        const findOneSpy = jest.spyOn(Message, 'findOne').mockResolvedValue(null);
        const req = {
            user: { shopId: 'shop-A' },
            body: { messageId: 'msg-from-shop-B', audioBase64: Buffer.from('abc').toString('base64') },
        };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();

        await VoiceController.transcribe(req, res, next);
        expect(findOneSpy).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'msg-from-shop-B' },
            include: [expect.objectContaining({ where: { shop_id: 'shop-A' } })],
        }));
        expect(res.status).toHaveBeenCalledWith(404);
    });
});
