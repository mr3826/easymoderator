import type { Message } from "@/api/types/conversation";
import { dayKeyDhaka } from "./inboxUi";

/** Consecutive messages from one sender within this gap share a group. */
export const MESSAGE_GROUP_WINDOW_MS = 5 * 60 * 1000;

export interface MessageDaySeparator {
  kind: "day";
  key: string;
  at: string;
}

export interface MessageGroup {
  kind: "group";
  id: string;
  sender: string;
  outbound: boolean;
  messages: Message[];
  startAt: string;
  endAt: string;
}

export type MessageGroupItem = MessageDaySeparator | MessageGroup;

/**
 * Build the transcript as data first: date separators in Asia/Dhaka, then
 * sender groups. A group never crosses a date boundary and never mixes
 * senders, so a customer message can never render as ours.
 */
export function buildMessageGroups(messages: Message[]): MessageGroupItem[] {
  const out: MessageGroupItem[] = [];
  let currentDay: string | null = null;
  let group: MessageGroup | null = null;

  for (const message of messages) {
    const at = message.created_at;
    const ts = new Date(at).getTime();
    const dayKey = dayKeyDhaka(at);

    if (dayKey !== currentDay) {
      if (dayKey) out.push({ kind: "day", key: dayKey, at });
      currentDay = dayKey;
      group = null;
    }

    const sender = String(message.sender || "customer");
    const outbound = sender !== "customer";
    const prevTs = group ? new Date(group.endAt).getTime() : Number.NaN;
    const joinsExisting =
      group != null &&
      group.sender === sender &&
      Number.isFinite(ts) &&
      Number.isFinite(prevTs) &&
      ts - prevTs < MESSAGE_GROUP_WINDOW_MS;

    if (group && joinsExisting) {
      group.messages.push(message);
      group.endAt = at;
    } else {
      group = {
        kind: "group",
        id: message.id || `group-${out.length}`,
        sender,
        outbound,
        messages: [message],
        startAt: at,
        endAt: at,
      };
      out.push(group);
    }
  }

  return out;
}
