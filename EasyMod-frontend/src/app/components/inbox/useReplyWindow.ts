import { useEffect, useMemo, useState } from "react";
import type { Conversation, Message } from "@/api/types/conversation";
import { REPLY_WINDOW_MS, resolveReplyWindow, type ReplyWindowState } from "./replyWindow";

/** Hard cap accepted by setTimeout (32-bit signed ms). */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Live 24h reply-window state for the selected conversation.
 *
 * Ticks exactly when the rounded remaining label would change (hour boundary,
 * minute boundary, then expiry) so the label is never overstated and the UI
 * flips to the closed panel the moment the window expires — no reload needed.
 * The clock is anchored to the customer's latest inbound message; merchant /
 * AI replies never move it.
 */
export function useReplyWindow(
  conversation: Pick<Conversation, "id" | "last_inbound_at" | "is_history_import"> | null | undefined,
  messages: Array<Pick<Message, "sender" | "created_at" | "is_history_import">>,
): ReplyWindowState {
  const [nowMs, setNowMs] = useState(() => Date.now());

  const state = useMemo(
    () => resolveReplyWindow({ conversation, messages, nowMs }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversation, conversation?.id, conversation?.last_inbound_at, conversation?.is_history_import, messages, nowMs],
  );

  const referenceAt = state.referenceAt;
  const isExpired = state.isExpired;
  const remainingMs = state.remainingMs;

  // A new reference (conversation switch or newer customer message) snaps the
  // clock to the real current time so a stale tick can never overstate time.
  useEffect(() => {
    setNowMs(Date.now());
  }, [referenceAt]);

  useEffect(() => {
    if (!referenceAt || isExpired) return undefined;
    const tick = () => setNowMs(Date.now());
    const remaining = Math.max(0, new Date(referenceAt).getTime() + REPLY_WINDOW_MS - Date.now());
    // The displayed unit floors at whole hours above 1h, whole minutes under
    // 1h. Wake just after the next boundary where the floored value drops.
    const unitMs = remaining >= 3_600_000 ? 3_600_000 : 60_000;
    const remainder = remaining % unitMs;
    const delay = remainder === 0 ? 25 : remainder + 25;
    const timeout = window.setTimeout(tick, Math.min(delay, MAX_TIMEOUT_MS));
    return () => window.clearTimeout(timeout);
  }, [referenceAt, isExpired, remainingMs]);

  return state;
}
