import { describe, it, expect } from "vitest";
import type { Conversation, Message } from "@/api/types/conversation";
import { resolveReplyWindow, latestCustomerInboundAt, REPLY_WINDOW_MS } from "../replyWindow";
import { dayKeyDhaka, formatDhakaClock } from "../inboxUi";

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const conversation = (
  over: Partial<Pick<Conversation, "last_inbound_at" | "is_history_import">> & Record<string, unknown> = {},
) => ({ ...over });

const message = (sender: string, msAgo: number, extra: Partial<Message> = {}): Message => ({
  id: `${sender}-${msAgo}`,
  conversation_id: "c1",
  content: "hi",
  sender: sender as Message["sender"],
  message_type: "text",
  created_at: at(msAgo),
  updated_at: at(msAgo),
  ...extra,
});

describe("resolveReplyWindow — single source: customer's latest inbound message", () => {
  it("closes when there is no customer inbound clock (never falls back to updated_at)", () => {
    const legacy = resolveReplyWindow({
      conversation: conversation({ updated_at: at(1 * HOUR) }),
      messages: [],
      nowMs: NOW,
    });
    expect(legacy.referenceAt).toBeNull();
    expect(legacy.isExpired).toBe(true);
    expect(legacy.isOpen).toBe(false);
    expect(legacy.remainingMs).toBe(0);
  });

  it("closes a history-imported conversation with no live customer inbound", () => {
    const imported = resolveReplyWindow({
      conversation: conversation({ is_history_import: true, last_inbound_at: null }),
      messages: [message("customer", 2 * HOUR, { is_history_import: true })],
      nowMs: NOW,
    });
    expect(imported.referenceAt).toBeNull();
    expect(imported.isExpired).toBe(true);
  });

  it("uses the live customer message and ignores imported rows and non-customer senders", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ is_history_import: true, last_inbound_at: at(12 * HOUR) }),
      messages: [
        message("customer", 30 * HOUR, { is_history_import: true }),
        message("customer", 25 * HOUR, { is_history_import: true }),
        message("agent", 1 * HOUR),
        message("ai", 30 * MIN),
        message("business", 20 * MIN),
        message("customer", 15 * MIN),
      ],
      nowMs: NOW,
    });
    expect(state.referenceAt).toBe(at(15 * MIN));
    expect(state.isOpen).toBe(true);
    expect(state.isExpired).toBe(false);
    expect(state.hoursElapsed).toBeCloseTo(0.25, 5);
  });

  it("takes the MAX of the server last_inbound_at and live customer rows (stale snapshot cannot overstate)", () => {
    // Server snapshot says 23h ago; an SSE customer message 30m ago is newer.
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(23 * HOUR) }),
      messages: [message("customer", 30 * MIN)],
      nowMs: NOW,
    });
    expect(state.referenceAt).toBe(at(30 * MIN));
    expect(state.remainingMs).toBe(REPLY_WINDOW_MS - 30 * MIN);
    expect(state.hoursLeft).toBe(23);
    expect(state.minutesLeft).toBe(23 * 60 + 30);
  });

  it("never lets a merchant or AI reply extend the window", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(24 * HOUR) }),
      messages: [
        message("customer", 24 * HOUR),
        message("agent", 2 * HOUR),
        message("ai", 1 * HOUR),
        message("business", 10 * MIN),
      ],
      nowMs: NOW,
    });
    expect(state.referenceAt).toBe(at(24 * HOUR));
    expect(state.isExpired).toBe(true);
    expect(state.remainingMs).toBe(0);

    // Same at the 23h59m boundary: our newer replies do not buy extra time.
    const boundary = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(23 * HOUR + 59 * MIN) }),
      messages: [message("customer", 23 * HOUR + 59 * MIN), message("agent", 1 * MIN)],
      nowMs: NOW,
    });
    expect(boundary.isExpired).toBe(false);
    expect(boundary.minutesLeft).toBe(1);
    expect(boundary.hoursLeft).toBe(0);
  });
});

describe("resolveReplyWindow — rounding never overstates", () => {
  it("23h59m elapsed: 1 minute left, 0 whole hours, still open and amber", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(23 * HOUR + 59 * MIN) }),
      messages: [],
      nowMs: NOW,
    });
    expect(state.isExpired).toBe(false);
    expect(state.isOpen).toBe(true);
    expect(state.isWarning).toBe(true);
    expect(state.remainingMs).toBe(1 * MIN);
    expect(state.hoursLeft).toBe(0);
    expect(state.minutesLeft).toBe(1);
  });

  it("24h00m elapsed: expired with zero remaining", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(24 * HOUR) }),
      messages: [],
      nowMs: NOW,
    });
    expect(state.isExpired).toBe(true);
    expect(state.isOpen).toBe(false);
    expect(state.remainingMs).toBe(0);
    expect(state.hoursLeft).toBe(0);
    expect(state.minutesLeft).toBe(0);
  });

  it("rounds hours down (22h13m elapsed → 1h left, not 2h)", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(22 * HOUR + 13 * MIN) }),
      messages: [],
      nowMs: NOW,
    });
    expect(state.remainingMs).toBe(1 * HOUR + 47 * MIN);
    expect(state.hoursLeft).toBe(1);
    expect(state.minutesLeft).toBe(107);
    expect(state.isWarning).toBe(false);
  });

  it("one second before expiry shows under a minute and is not expired", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: at(24 * HOUR - 1000) }),
      messages: [],
      nowMs: NOW,
    });
    expect(state.isExpired).toBe(false);
    expect(state.minutesLeft).toBe(0);
    expect(state.remainingMs).toBe(1000);
  });

  it("a live customer message 23h59m old keeps the window open exactly one more minute", () => {
    const state = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: null }),
      messages: [message("customer", 23 * HOUR + 59 * MIN)],
      nowMs: NOW,
    });
    expect(state.referenceAt).toBe(at(23 * HOUR + 59 * MIN));
    expect(state.isExpired).toBe(false);
    expect(state.minutesLeft).toBe(1);
  });
});

describe("resolveReplyWindow — browser timezone independence (Asia/Dhaka)", () => {
  it("computes remaining time from the instant regardless of the ISO offset notation", () => {
    // Same instant written in UTC and in Dhaka time (+06:00).
    const utc = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: "2026-12-25T18:00:00Z" }),
      messages: [],
      nowMs: Date.parse("2026-12-26T17:59:00Z"),
    });
    const dhaka = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: "2026-12-26T00:00:00+06:00" }),
      messages: [],
      nowMs: Date.parse("2026-12-26T17:59:00Z"),
    });
    expect(utc.referenceAt).toBe(dhaka.referenceAt);
    expect(utc.remainingMs).toBe(60_000);
    expect(utc.minutesLeft).toBe(1);
    expect(dhaka.minutesLeft).toBe(1);

    const expiredDhaka = resolveReplyWindow({
      conversation: conversation({ last_inbound_at: "2026-12-26T00:00:00+06:00" }),
      messages: [],
      nowMs: Date.parse("2026-12-26T18:00:00Z"),
    });
    expect(expiredDhaka.isExpired).toBe(true);
  });

  it("pins day keys and clock labels to Asia/Dhaka (midnight Dhaka crossing)", () => {
    // 18:30Z on 25 Dec is 00:30 on 26 Dec in Dhaka.
    expect(dayKeyDhaka("2026-12-25T18:30:00Z")).toBe("2026-12-26");
    expect(dayKeyDhaka("2026-12-25T17:59:00Z")).toBe("2026-12-25");
    expect(formatDhakaClock("2026-12-25T18:30:00Z", "en")).toMatch(/12:30\s*AM/i);
  });

  it("latestCustomerInboundAt returns the ISO instant of the newest customer inbound", () => {
    const ref = latestCustomerInboundAt({
      conversation: conversation({ last_inbound_at: at(20 * HOUR) }),
      messages: [message("customer", 2 * HOUR), message("agent", 1 * HOUR)],
    });
    expect(ref).toBe(at(2 * HOUR));
  });
});
