import { describe, expect, it } from "vitest";
import { resolveReplyWindow } from "../replyWindow";

const HOUR = 3600 * 1000;
const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("resolveReplyWindow — server/UI 24h agreement with imported history", () => {
    it("never treats an imported Page-only conversation as open for reply", () => {
        const state = resolveReplyWindow({
            conversation: {
                last_inbound_at: null,
                updated_at: ago(30 * 60 * 1000), // recent real Page message time
                is_history_import: true,
            },
            messages: [
                { sender: "business", created_at: ago(30 * 60 * 1000), is_history_import: true },
            ],
            nowMs: NOW,
        });
        expect(state.referenceAt).toBeNull();
        expect(state.isExpired).toBe(true);
        expect(state.isOpen).toBe(false);
    });

    it("ignores imported customer rows when no server last_inbound_at exists", () => {
        const state = resolveReplyWindow({
            conversation: { last_inbound_at: null, updated_at: ago(10 * 60 * 1000), is_history_import: true },
            messages: [
                { sender: "customer", created_at: ago(2 * HOUR), is_history_import: true },
            ],
            nowMs: NOW,
        });
        expect(state.referenceAt).toBeNull();
        expect(state.isOpen).toBe(false);
    });

    it("uses server last_inbound_at advanced by the importer from a real customer time", () => {
        const state = resolveReplyWindow({
            conversation: {
                last_inbound_at: ago(2 * HOUR),
                updated_at: ago(90 * 24 * HOUR),
                is_history_import: true,
            },
            messages: [
                { sender: "customer", created_at: ago(2 * HOUR), is_history_import: true },
                { sender: "business", created_at: ago(1 * HOUR), is_history_import: true },
            ],
            nowMs: NOW,
        });
        expect(state.referenceAt).toBe(ago(2 * HOUR));
        expect(state.isOpen).toBe(true);
        expect(state.isWarning).toBe(false);
    });

    it("keeps exact 23h/24h boundaries", () => {
        const at = (hours: number) => resolveReplyWindow({
            conversation: { last_inbound_at: ago(hours * HOUR), updated_at: ago(48 * HOUR), is_history_import: false },
            messages: [],
            nowMs: NOW,
        });

        expect(at(22.999)).toMatchObject({ isOpen: true, isWarning: false, isExpired: false });
        expect(at(23)).toMatchObject({ isOpen: true, isWarning: true, isExpired: false });
        expect(at(23.999)).toMatchObject({ isOpen: true, isWarning: true, isExpired: false });
        expect(at(24)).toMatchObject({ isOpen: false, isWarning: false, isExpired: true });
        expect(at(24.001)).toMatchObject({ isOpen: false, isExpired: true });
    });

    it("carries a live customer message in an imported thread forward after it joins", () => {
        // The webhook sets last_inbound_at for the live message; even without
        // it, the live (non-imported) customer row counts.
        const state = resolveReplyWindow({
            conversation: { last_inbound_at: null, updated_at: ago(90 * 24 * HOUR), is_history_import: true },
            messages: [
                { sender: "customer", created_at: ago(3 * HOUR), is_history_import: true },
                { sender: "customer", created_at: ago(15 * 60 * 1000), is_history_import: false },
            ],
            nowMs: NOW,
        });
        expect(state.referenceAt).toBe(ago(15 * 60 * 1000));
        expect(state.isOpen).toBe(true);
    });

    it("preserves the legacy updated_at fallback for non-imported conversations", () => {
        const state = resolveReplyWindow({
            conversation: { last_inbound_at: null, updated_at: ago(1 * HOUR), is_history_import: false },
            messages: [],
            nowMs: NOW,
        });
        expect(state.referenceAt).toBe(ago(1 * HOUR));
        expect(state.isOpen).toBe(true);
    });
});
