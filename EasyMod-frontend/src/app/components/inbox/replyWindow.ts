import type { Conversation, Message } from "@/api/types/conversation";

export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ReplyWindowState {
  /** Timestamp the 24h window is measured from (null = no customer inbound). */
  referenceAt: string | null;
  hoursElapsed: number;
  /** Milliseconds left in the 24h window (never negative). */
  remainingMs: number;
  /** Whole hours left, rounded DOWN so the UI never overstates the window. */
  hoursLeft: number;
  /** Whole minutes left, rounded DOWN (used under one hour). */
  minutesLeft: number;
  isExpired: boolean;
  isWarning: boolean;
  /** True while the 24h customer-service window is open. */
  isOpen: boolean;
}

function validTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * ONE source for the reply window, the closed-window panel and "last active":
 * the time of the customer's latest inbound message.
 *
 *  - `last_inbound_at` is the server-computed inbound clock (max of
 *    metadata.last_inbound_at and live customer messages).
 *  - Live customer rows from the loaded transcript are considered too, and the
 *    MAX of both wins: an SSE message newer than the list snapshot reopens /
 *    extends the window immediately, and a stale snapshot can never overstate
 *    the remaining time.
 *  - Merchant, AI and business replies are NOT customer messages: they never
 *    move the reference time.
 *  - Imported history rows are view-only and never count as a live customer
 *    turn. A history-imported conversation with no customer inbound has no
 *    reference at all (closed).
 *  - Legacy conversations with neither `last_inbound_at` nor a customer row are
 *    treated as having no inbound clock (closed) rather than falling back to
 *    `updated_at`, which outbound/AI activity bumps.
 */
export function latestCustomerInboundAt({
  conversation,
  messages,
}: {
  conversation: Pick<Conversation, "last_inbound_at" | "is_history_import"> | null | undefined;
  messages: Array<Pick<Message, "sender" | "created_at" | "is_history_import">>;
}): string | null {
  if (!conversation) return null;
  const candidates: number[] = [];
  const serverInbound = validTimestamp(conversation.last_inbound_at);
  if (serverInbound !== null) candidates.push(serverInbound);
  for (const message of messages) {
    if (message.sender !== "customer" || message.is_history_import === true) continue;
    const ts = validTimestamp(message.created_at);
    if (ts !== null) candidates.push(ts);
  }
  if (candidates.length === 0) return null;
  return new Date(Math.max(...candidates)).toISOString();
}

export function resolveReplyWindow({
  conversation,
  messages,
  nowMs = Date.now(),
}: {
  conversation: Pick<Conversation, "last_inbound_at" | "is_history_import"> | null | undefined;
  messages: Array<Pick<Message, "sender" | "created_at" | "is_history_import">>;
  nowMs?: number;
}): ReplyWindowState {
  if (!conversation) {
    return {
      referenceAt: null,
      hoursElapsed: 0,
      remainingMs: REPLY_WINDOW_MS,
      hoursLeft: 24,
      minutesLeft: 24 * 60,
      isExpired: false,
      isWarning: false,
      isOpen: true,
    };
  }
  const referenceAt = latestCustomerInboundAt({ conversation, messages });
  const referenceMs = validTimestamp(referenceAt);
  if (referenceMs === null) {
    return {
      referenceAt: null,
      hoursElapsed: Number.POSITIVE_INFINITY,
      remainingMs: 0,
      hoursLeft: 0,
      minutesLeft: 0,
      isExpired: true,
      isWarning: false,
      isOpen: false,
    };
  }
  const elapsedMs = Math.max(0, nowMs - referenceMs);
  const hoursElapsed = elapsedMs / 3_600_000;
  const remainingMs = Math.max(0, REPLY_WINDOW_MS - elapsedMs);
  const isExpired = remainingMs <= 0;
  return {
    referenceAt,
    hoursElapsed,
    remainingMs,
    hoursLeft: Math.floor(remainingMs / 3_600_000),
    minutesLeft: Math.floor(remainingMs / 60_000),
    isExpired,
    isWarning: !isExpired && hoursElapsed >= 23,
    isOpen: !isExpired,
  };
}
