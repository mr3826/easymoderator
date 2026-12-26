import { describe, it, expect } from "vitest";
import type { TFunction } from "i18next";
import type { Conversation, Message } from "@/api/types/conversation";
import { buildMessageGroups, MESSAGE_GROUP_WINDOW_MS } from "../inboxGroups";
import {
  conversationDisplayName,
  conversationPreview,
  conversationRowName,
  isWaitingOnCustomer,
  latestMessageAtForRow,
  rowBadgeModel,
  threadBadgeModel,
} from "../inboxUi";

const t = ((key: string) => key) as unknown as TFunction;

const msg = (id: string, sender: string, at: string, content = "hi"): Message => ({
  id,
  conversation_id: "conv-1",
  content,
  sender: sender as Message["sender"],
  message_type: "text",
  created_at: at,
  updated_at: at,
});

describe("buildMessageGroups — date separators and sender grouping", () => {
  it("groups consecutive messages from one sender within five minutes", () => {
    const base = Date.UTC(2026, 11, 25, 6, 0, 0); // 12:00 Asia/Dhaka
    const items = buildMessageGroups([
      msg("m1", "customer", new Date(base).toISOString()),
      msg("m2", "customer", new Date(base + 60_000).toISOString()),
      msg("m3", "customer", new Date(base + 60_000 + MESSAGE_GROUP_WINDOW_MS - 1).toISOString()),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0].kind).toBe("day");
    const group = items[1];
    expect(group.kind).toBe("group");
    if (group.kind !== "group") return;
    expect(group.sender).toBe("customer");
    expect(group.outbound).toBe(false);
    expect(group.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(group.endAt).toBe(new Date(base + 60_000 + MESSAGE_GROUP_WINDOW_MS - 1).toISOString());
  });

  it("starts a new group at the five-minute boundary", () => {
    const base = Date.UTC(2026, 11, 25, 6, 0, 0);
    const items = buildMessageGroups([
      msg("a", "customer", new Date(base).toISOString()),
      msg("b", "customer", new Date(base + MESSAGE_GROUP_WINDOW_MS).toISOString()),
    ]);
    const groups = items.filter((item) => item.kind === "group");
    expect(groups).toHaveLength(2);
  });

  it("never mixes senders in one group", () => {
    const base = Date.UTC(2026, 11, 25, 6, 0, 0);
    const items = buildMessageGroups([
      msg("c1", "customer", new Date(base).toISOString()),
      msg("a1", "agent", new Date(base + 30_000).toISOString()),
      msg("i1", "ai", new Date(base + 60_000).toISOString()),
      msg("c2", "customer", new Date(base + 90_000).toISOString()),
    ]);
    const groups = items.filter((item) => item.kind === "group");
    expect(groups.map((g) => (g.kind === "group" ? g.sender : ""))).toEqual(["customer", "agent", "ai", "customer"]);
    expect(groups.map((g) => (g.kind === "group" ? g.outbound : false))).toEqual([false, true, true, false]);
  });

  it("splits a group across a Dhaka date change even when the gap is under five minutes", () => {
    // 2026-12-25T17:58:00Z = 23:58 on 25 Dec in Dhaka
    // 2026-12-25T18:02:00Z = 00:02 on 26 Dec in Dhaka
    const items = buildMessageGroups([
      msg("before-midnight", "customer", "2026-12-25T17:58:00Z", "still today"),
      msg("after-midnight", "customer", "2026-12-25T18:02:00Z", "new day"),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["day", "group", "day", "group"]);
    const first = items[1];
    const second = items[3];
    expect(first.kind === "group" && first.messages.map((m) => m.id)).toEqual(["before-midnight"]);
    expect(second.kind === "group" && second.messages.map((m) => m.id)).toEqual(["after-midnight"]);
    expect(items[0].kind === "day" && items[0].key).toBe("2026-12-25");
    expect(items[2].kind === "day" && items[2].key).toBe("2026-12-26");
    // Sender identity is preserved — a customer message on either side of
    // midnight is never rendered as ours.
    expect(first.kind === "group" && first.outbound).toBe(false);
    expect(second.kind === "group" && second.outbound).toBe(false);
  });

  it("separates messages from different Dhaka days with a single day slot", () => {
    const items = buildMessageGroups([
      msg("d1", "customer", "2026-12-24T10:00:00Z"),
      msg("d1b", "customer", "2026-12-24T10:01:00Z"),
      msg("d2", "agent", "2026-12-25T10:00:00Z"),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["day", "group", "day", "group"]);
  });

  it("does not throw on an invalid timestamp (optimistic sends without created_at)", () => {
    const items = buildMessageGroups([
      msg("valid", "customer", "2026-12-25T10:00:00Z"),
      { ...msg("invalid", "agent", "2026-12-25T10:01:00Z"), created_at: undefined as unknown as string },
    ]);
    const groups = items.filter((item) => item.kind === "group");
    expect(groups).toHaveLength(2);
  });
});

describe("row helpers", () => {
  const baseConversation = (over: Partial<Conversation> = {}): Conversation => ({
    id: "conv-1",
    customer_id: "cust-1",
    customer: { id: "cust-1", name: "Alice" },
    channel: "facebook",
    status: "active",
    created_at: "2026-12-25T10:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
    ...over,
  } as Conversation);

  it("shows unnamed customers with the same name as the header plus a non-truncating PSID suffix", () => {
    const unnamed = baseConversation({
      customer: { id: "cust-1", name: "FACEBOOK_USER", channel_user_id: "12345678908455" } as never,
      title: null as never,
    });
    const name = conversationRowName(unnamed, t);
    expect(name.primary).toBe("inbox.unnamedCustomer");
    expect(name.suffix).toBe("…8455");
    expect(conversationDisplayName(unnamed, t)).toBe("inbox.unnamedCustomer · …8455");
  });

  it("parses the server fallback name 'Facebook customer · …8455' into the same row name", () => {
    const unnamed = baseConversation({
      customer: { id: "cust-1", name: "Facebook customer · …8455" } as never,
      title: "Facebook customer · …8455" as never,
    });
    const name = conversationRowName(unnamed, t);
    expect(name.primary).toBe("inbox.unnamedCustomer");
    expect(name.suffix).toBe("…8455");
  });

  it("uses the last message for the preview, maps media placeholders and marks our replies", () => {
    const withAttachment = baseConversation({ lastMessage: "[Attachment]" } as never);
    expect(conversationPreview(withAttachment, t)).toBe("inbox.preview.attachment");
    const ours = baseConversation({ lastMessage: "On its way" } as never);
    expect(conversationPreview(ours, t, true)).toBe("↩ On its way");
  });

  it("hides the row badge inside a tab where every row shares it", () => {
    const needs = baseConversation({ needs_merchant_reply: true, needs_merchant_reply_reason: "CUSTOMER_UNANSWERED" } as never);
    expect(rowBadgeModel(needs, "all", t)?.tone).toBe("needs");
    expect(rowBadgeModel(needs, "needs_review", t)).toBeNull();
    expect(threadBadgeModel(needs, t)?.tone).toBe("needs");

    const optedOut = baseConversation({ customer_opted_out: true } as never);
    expect(rowBadgeModel(optedOut, "needs_review", t)?.tone).toBe("blocked");
  });

  it("shows NO badge for a plain open conversation (no unproven 'Waiting' guess)", () => {
    const plainOpen = baseConversation({ needs_merchant_reply: false } as never);
    expect(isWaitingOnCustomer(plainOpen)).toBe(false);
    expect(threadBadgeModel(plainOpen, t)).toBeNull();
    expect(rowBadgeModel(plainOpen, "all", t)).toBeNull();
    // Even an unread open conversation with no needs-reply flag gets no badge.
    const unreadOpen = baseConversation({ needs_merchant_reply: false, unreadCount: 2 } as never);
    expect(threadBadgeModel(unreadOpen, t)).toBeNull();
    expect(rowBadgeModel(unreadOpen, "all", t)).toBeNull();
  });

  it("shows the Waiting badge only when the latest-message sender proves we sent last", () => {
    const weSentLast = baseConversation({
      needs_merchant_reply: false,
      last_message_sender: "agent",
    } as never);
    expect(isWaitingOnCustomer(weSentLast)).toBe(true);
    expect(threadBadgeModel(weSentLast, t)?.tone).toBe("wait");
    expect(rowBadgeModel(weSentLast, "all", t)?.label).toBe("inbox.status.waiting");

    const aiSentLast = baseConversation({ last_message_sender: "ai" } as never);
    expect(threadBadgeModel(aiSentLast, t)?.tone).toBe("wait");

    const customerSentLast = baseConversation({ needs_merchant_reply: false, last_message_sender: "customer" } as never);
    expect(isWaitingOnCustomer(customerSentLast)).toBe(false);
    expect(threadBadgeModel(customerSentLast, t)).toBeNull();

    // needs-reply wins over waiting when the flag is set.
    const flagged = baseConversation({ needs_merchant_reply: true, last_message_sender: "agent" } as never);
    expect(threadBadgeModel(flagged, t)?.tone).toBe("needs");
  });

  it("row time comes from the latest message clock, never updated_at", () => {
    const updatedNow = "2026-12-25T11:58:00Z"; // 2 minutes ago
    const inbound32m = "2026-12-25T11:28:00Z"; // 32 minutes ago
    const conv = baseConversation({
      updated_at: updatedNow,
      last_inbound_at: inbound32m,
    } as never);
    expect(latestMessageAtForRow(conv)).toBe("2026-12-25T11:28:00.000Z");

    const withLatest = baseConversation({
      updated_at: updatedNow,
      last_inbound_at: inbound32m,
      last_message_at: "2026-12-25T11:40:00Z",
    } as never);
    expect(latestMessageAtForRow(withLatest)).toBe("2026-12-25T11:40:00.000Z");

    // No message clock in the payload: return null (row hides the time) rather
    // than falling back to updated_at.
    const noClock = baseConversation({ updated_at: updatedNow } as never);
    expect(latestMessageAtForRow(noClock)).toBeNull();
  });
});
