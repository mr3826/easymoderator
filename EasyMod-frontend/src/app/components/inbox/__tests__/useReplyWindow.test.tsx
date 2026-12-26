import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { Message } from "@/api/types/conversation";
import { useReplyWindow } from "../useReplyWindow";

const HOUR = 3_600_000;
const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const customerMessage = (msAgo: number): Message => ({
  id: `c-${msAgo}`,
  conversation_id: "conv-1",
  content: "hello",
  sender: "customer",
  message_type: "text",
  created_at: ago(msAgo),
  updated_at: ago(msAgo),
});

const agentMessage = (msAgo: number): Message => ({
  ...customerMessage(msAgo),
  id: `a-${msAgo}`,
  sender: "agent",
  content: "reply",
});

describe("useReplyWindow — live expiry while the thread stays open", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips from open to expired at the boundary without a reload", () => {
    const conversation = { id: "conv-1", last_inbound_at: ago(23 * HOUR + 59 * MIN) };
    const { result, rerender } = renderHook(
      ({ messages }: { messages: Message[] }) => useReplyWindow(conversation, messages),
      { initialProps: { messages: [] as Message[] } },
    );

    expect(result.current.isExpired).toBe(false);
    expect(result.current.minutesLeft).toBe(1);
    expect(result.current.hoursLeft).toBe(0);

    // 30 seconds later the minute label is unchanged (rounded down, not up).
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(result.current.isExpired).toBe(false);
    expect(result.current.minutesLeft).toBe(0);

    // Crossing the 24h boundary flips the state without remount / reload.
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(result.current.isExpired).toBe(true);
    expect(result.current.remainingMs).toBe(0);
    rerender({ messages: [] });
    expect(result.current.isExpired).toBe(true);
  });

  it("merchant and AI replies after the last customer message never extend the window", () => {
    const conversation = { id: "conv-1", last_inbound_at: ago(23 * HOUR + 59 * MIN) };
    const messages = [
      customerMessage(23 * HOUR + 59 * MIN),
      agentMessage(10 * MIN),
      agentMessage(5 * MIN),
    ];
    const { result } = renderHook(() => useReplyWindow(conversation, messages));
    expect(result.current.referenceAt).toBe(ago(23 * HOUR + 59 * MIN));
    expect(result.current.isExpired).toBe(false);
    expect(result.current.minutesLeft).toBe(1);

    act(() => { vi.advanceTimersByTime(30_000); });
    expect(result.current.isExpired).toBe(false);
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(result.current.isExpired).toBe(true);
  });

  it("a newer live customer message refreshes the reference and reopens the window", () => {
    const conversation = { id: "conv-1", last_inbound_at: ago(25 * HOUR) };
    const { result, rerender } = renderHook(
      ({ messages }: { messages: Message[] }) => useReplyWindow(conversation, messages),
      { initialProps: { messages: [] as Message[] } },
    );
    expect(result.current.isExpired).toBe(true);

    rerender({ messages: [customerMessage(1 * MIN)] });
    expect(result.current.referenceAt).toBe(ago(1 * MIN));
    expect(result.current.isExpired).toBe(false);
    expect(result.current.hoursLeft).toBe(23);
    expect(result.current.minutesLeft).toBe(23 * 60 + 59);
  });

  it("ticks the remaining label while the window is open", () => {
    const conversation = { id: "conv-1", last_inbound_at: ago(23 * HOUR + 58 * MIN + 30_000) };
    const { result } = renderHook(() => useReplyWindow(conversation, []));
    // 1m30s left → 1 whole minute (floored).
    expect(result.current.minutesLeft).toBe(1);
    act(() => { vi.advanceTimersByTime(31_000); });
    // 59s left → 0 whole minutes (under a minute, still open).
    expect(result.current.minutesLeft).toBe(0);
    expect(result.current.isExpired).toBe(false);
  });
});
