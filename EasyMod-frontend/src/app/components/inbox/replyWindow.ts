import type { Conversation, Message } from "@/api/types/conversation";

export interface ReplyWindowState {
  /** Timestamp the 24h window is measured from (null = no customer inbound). */
  referenceAt: string | null;
  hoursElapsed: number;
  isExpired: boolean;
  isWarning: boolean;
  /** True while the 24h customer-service window is open. */
  isOpen: boolean;
}

/**
 * Single source of truth for the Inbox 24h reply-window UI calculation.
 *
 * Agreement rules with the server policy (twentyFourHourWindow):
 *  - Prefer the server-supplied `last_inbound_at` (metadata.last_inbound_at).
 *    The history importer advances that value ONLY from a real customer
 *    message timestamp and only together with the server consent clock.
 *  - Imported messages are view-only and never count as a live customer turn.
 *  - A history-imported conversation with no customer inbound must NOT fall
 *    back to `updated_at` (a Page-only imported thread would otherwise look
 *    open for reply). Non-imported legacy conversations keep the old fallback.
 */
export function resolveReplyWindow({
  conversation,
  messages,
  nowMs = Date.now(),
}: {
  conversation: Pick<Conversation, "last_inbound_at" | "updated_at" | "is_history_import"> | null | undefined;
  messages: Array<Pick<Message, "sender" | "created_at" | "is_history_import">>;
  nowMs?: number;
}): ReplyWindowState {
  if (!conversation) {
    return { referenceAt: null, hoursElapsed: 0, isExpired: false, isWarning: false, isOpen: true };
  }
  const reversed = [...messages].reverse();
  const latestLiveCustomer = reversed.find(
    (message) => message.sender === "customer" && message.is_history_import !== true,
  );
  const latestInboundAt = conversation.last_inbound_at || latestLiveCustomer?.created_at;
  const fallbackInboundAt = conversation.is_history_import === true
    ? undefined
    : conversation.updated_at;
  const referenceAt = latestInboundAt || fallbackInboundAt || null;
  const hoursElapsed = referenceAt
    ? (nowMs - new Date(referenceAt).getTime()) / 3600000
    : Number.POSITIVE_INFINITY;
  const isExpired = hoursElapsed >= 24;
  return {
    referenceAt,
    hoursElapsed,
    isExpired,
    isWarning: hoursElapsed >= 23 && hoursElapsed < 24,
    isOpen: !isExpired,
  };
}
