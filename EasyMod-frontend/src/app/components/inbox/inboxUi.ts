import type { TFunction } from "i18next";
import type { Conversation } from "@/api/types/conversation";
import { formatRelative } from "../customers/customerDisplay";
import { latestCustomerInboundAt } from "./replyWindow";

/** Inbox workspace geometry (must match the queue/context column classes). */
export const INBOX_QUEUE_WIDTH = 304;
export const INBOX_CONTEXT_WIDTH = 330;
export const INBOX_THREAD_MIN_WIDTH = 560;
/** The context column is pinned only while the thread keeps its 560px minimum. */
export const INBOX_PINNED_MIN_WORK_WIDTH =
  INBOX_QUEUE_WIDTH + INBOX_CONTEXT_WIDTH + INBOX_THREAD_MIN_WIDTH;

export const INBOX_CONTEXT_STORAGE_KEY = "easymod:inbox:context-open";

export function inboxLocale(language: string): string {
  return language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-US";
}

/** Numbers, dates, times and money only — never message text, phones or IDs. */
export function formatInboxNumber(value: number, language: string): string {
  return new Intl.NumberFormat(inboxLocale(language)).format(value);
}

/** Products convention: ৳ + locale digits, no decimals (৳১,২৯০). */
export function formatTaka(value: number, language: string): string {
  const amount = Math.round(Number(value) || 0);
  return `৳${formatInboxNumber(amount, language)}`;
}

function validDate(iso: string | number | Date | null | undefined): Date | null {
  if (iso == null || iso === "") return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDhakaClock(iso: string | number | Date, language: string): string {
  const date = validDate(iso);
  if (!date) return "";
  return new Intl.DateTimeFormat(inboxLocale(language), {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Dhaka",
  })
    .format(date)
    .toUpperCase();
}

export function dayKeyDhaka(iso: string | number | Date): string {
  const date = validDate(iso);
  if (!date) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(date);
}

export function formatDayLabel(
  iso: string | number | Date,
  language: string,
  t: TFunction,
  now: number = Date.now(),
): string {
  const date = validDate(iso);
  if (!date) return "";
  const key = dayKeyDhaka(date);
  if (key === dayKeyDhaka(now)) return t("inbox.date.today");
  if (key === dayKeyDhaka(now - 86_400_000)) return t("inbox.date.yesterday");
  return new Intl.DateTimeFormat(inboxLocale(language), {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Dhaka",
  }).format(date);
}

/** Customers page relative formatter (e.g. "২০ ঘণ্টা আগে"). */
export function formatInboxRelative(iso: string, language: string): string {
  return formatRelative(iso, language);
}

export function shortId(id: string): string {
  const value = String(id || "");
  return value.length > 12 ? `${value.slice(0, 8)}…` : value;
}

export function isOutboundSender(sender?: string | null): boolean {
  return sender !== "customer";
}

/**
 * The server writes unnamed Messenger customers as
 * "Facebook customer · …8455" (last 4 chars of the PSID). Parse that suffix so
 * the row can keep it non-truncating instead of cutting the identifying digits.
 */
const FALLBACK_CUSTOMER_NAME_RE = /^(?:Facebook customer|Customer|ফেসবুক ক্রেতা|ক্রেতা)\s*·\s*…?\s*([A-Za-z0-9]+)$/i;

export function fallbackNameSuffix(name?: string | null): string | null {
  const match = FALLBACK_CUSTOMER_NAME_RE.exec(String(name || "").trim());
  return match ? match[1].slice(-4) : null;
}

export function isPlaceholderName(name?: string | null): boolean {
  if (!name) return true;
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(trimmed)) return true;
  if (FALLBACK_CUSTOMER_NAME_RE.test(trimmed)) return true;
  return ["no title", "facebook user", "messenger user", "instagram user"].includes(trimmed.toLowerCase());
}

/** Trailing characters (PSID suffix) that identify an unnamed customer. */
export function unnamedSuffix(conversation: Conversation): string | null {
  const fromName = fallbackNameSuffix(conversation.customer?.name)
    || fallbackNameSuffix(conversation.title);
  if (fromName) return fromName;
  const raw = conversation.customer?.channel_user_id;
  if (typeof raw === "string" && raw.trim()) {
    const digits = raw.replace(/\D/g, "");
    return (digits.length >= 4 ? digits : raw).slice(-4);
  }
  const phone = conversation.customer?.phone;
  if (typeof phone === "string" && phone.trim()) {
    return phone.replace(/\D/g, "").slice(-4) || null;
  }
  return null;
}

/**
 * Timestamp for the queue row. Comes from the latest message in the thread:
 * a locally-known `last_message_at` (after send / SSE) first, then the
 * server-computed inbound clock `last_inbound_at` (latest live customer
 * message). Never `updated_at` — that is bumped by outbound/AI/edits.
 * Returns null when the payload carries no message timestamp (the row then
 * shows no time instead of a misleading one).
 */
export function latestMessageAtForRow(conversation: Conversation): string | null {
  const direct = validDate(conversation.last_message_at);
  if (direct) return direct.toISOString();
  return latestCustomerInboundAt({ conversation, messages: [] });
}

export interface RowName {
  primary: string;
  suffix: string | null;
}

/**
 * Row name. Unnamed customers keep the digits that identify them in a
 * non-truncating suffix: "Facebook · …8455".
 */
export function conversationRowName(conversation: Conversation, t: TFunction): RowName {
  const title = conversation.title?.trim();
  const customerName = conversation.customer?.name?.trim();
  if (!isPlaceholderName(customerName)) return { primary: customerName as string, suffix: null };
  if (!isPlaceholderName(title)) return { primary: title as string, suffix: null };
  const suffix = unnamedSuffix(conversation);
  if (suffix) return { primary: t("inbox.unnamedCustomer"), suffix: `…${suffix}` };
  return { primary: t("inbox.unknownCustomer"), suffix: null };
}

/** Full display name for the thread header and context column. */
export function conversationDisplayName(conversation: Conversation, t: TFunction): string {
  const title = conversation.title?.trim();
  const customerName = conversation.customer?.name?.trim();
  if (!isPlaceholderName(customerName)) return customerName as string;
  if (!isPlaceholderName(title)) return title as string;
  const suffix = unnamedSuffix(conversation);
  if (suffix) return `${t("inbox.defaultFacebookCustomer")} · …${suffix}`;
  return t("inbox.unknownCustomer");
}

const CHANNEL_BRAND: Record<string, string> = {
  facebook: "Messenger",
  messenger: "Messenger",
  meta: "Messenger",
  instagram: "Instagram",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  web: "Website",
  webchat: "Website",
  website: "Website",
};

export function channelBrand(conversation: Conversation): string {
  const channel = String(conversation.channel || "").toLowerCase();
  if (CHANNEL_BRAND[channel]) return CHANNEL_BRAND[channel];
  const platform = String(conversation.metaChannel?.platform || "").toLowerCase();
  if (CHANNEL_BRAND[platform]) return CHANNEL_BRAND[platform];
  return channel ? channel.charAt(0).toUpperCase() + channel.slice(1) : "Messenger";
}

/** Connected Page name when present, otherwise the channel brand. */
export function conversationPageLabel(conversation: Conversation): string {
  const pageName = conversation.metaChannel?.displayName?.trim();
  return pageName || channelBrand(conversation);
}

const PREVIEW_TAGS: Record<string, string> = {
  "[attachment]": "inbox.preview.attachment",
  "[attachments]": "inbox.preview.attachment",
  "[image]": "inbox.preview.image",
  "[photo]": "inbox.preview.image",
  "[video]": "inbox.preview.video",
  "[audio]": "inbox.preview.voice",
  "[voice]": "inbox.preview.voice",
  "[file]": "inbox.preview.file",
  "[document]": "inbox.preview.file",
  "[sticker]": "inbox.preview.sticker",
};

/** One-line queue preview. Our replies are prefixed with "↩". */
export function conversationPreview(
  conversation: Conversation,
  t: TFunction,
  outbound = false,
): string {
  const raw = (conversation.lastMessage || "").trim();
  if (!raw) return "";
  const mapped = PREVIEW_TAGS[raw.toLowerCase()];
  const text = mapped ? t(mapped) : raw.replace(/\s+/g, " ");
  return outbound ? `↩ ${text}` : text;
}

/**
 * Literal display map for `needs_merchant_reply_reason` (ADR-0013 §9).
 * Server codes are SCREAMING_SNAKE; display keys are camelCase literals so the
 * translation-coverage test verifies both locales. Never build a t() key by
 * interpolation.
 */
export const REPLY_REASON_LABEL_KEYS: Record<string, string> = {
  HITL_REQUIRED: "inbox.replyReason.hitlRequired",
  HUMAN_REQUIRED: "inbox.replyReason.humanRequired",
  CUSTOMER_UNANSWERED: "inbox.replyReason.customerUnanswered",
  AI_PAUSED: "inbox.replyReason.aiPaused",
  PROVIDER_SEND_FAILED: "inbox.replyReason.providerSendFailed",
  LOW_CONFIDENCE: "inbox.replyReason.lowConfidence",
  SENTIMENT_NEGATIVE: "inbox.replyReason.sentimentNegative",
  MANUAL_TAKEOVER: "inbox.replyReason.manualTakeover",
  DRAFT_REVIEW_REQUIRED: "inbox.replyReason.draftReviewRequired",
  AI_FAILED: "inbox.replyReason.aiFailed",
  SEND_FAILED: "inbox.replyReason.sendFailed",
  NO_REPLY_NEEDED: "inbox.replyReason.noReplyNeeded",
  UNAVAILABLE: "inbox.replyReason.unavailable",
  hitlRequired: "inbox.replyReason.hitlRequired",
  humanRequired: "inbox.replyReason.humanRequired",
  customerUnanswered: "inbox.replyReason.customerUnanswered",
  aiPaused: "inbox.replyReason.aiPaused",
  providerSendFailed: "inbox.replyReason.providerSendFailed",
  lowConfidence: "inbox.replyReason.lowConfidence",
  sentimentNegative: "inbox.replyReason.sentimentNegative",
  manualTakeover: "inbox.replyReason.manualTakeover",
};

export function replyReasonLabel(t: TFunction, reason: string | null | undefined): string {
  const key = REPLY_REASON_LABEL_KEYS[String(reason ?? "")];
  return key ? t(key) : t("inbox.replyReason.needsReply");
}

export type RowTone = "needs" | "wait" | "resolved" | "blocked" | "plain";

export const ROW_TONE_CLASS: Record<RowTone, string> = {
  needs: "bg-em-sunlight-100 text-em-sunlight-700",
  wait: "bg-em-info-100 text-em-info-700",
  resolved: "bg-em-success-100 text-em-success-700",
  blocked: "bg-em-danger-100 text-em-danger-700",
  plain: "bg-em-bg-muted text-em-text-secondary",
};

export interface StatusBadgeModel {
  key: string;
  label: string;
  tone: RowTone;
}

export function isOptedOut(conversation: Conversation): boolean {
  return conversation.customer_opted_out === true;
}

export function needsReply(conversation: Conversation): boolean {
  return conversation.needs_merchant_reply === true;
}

/**
 * Data proves we sent the last message only when the latest-message sender is
 * known (live SSE / local send) and is not the customer. The list endpoint
 * does not expose a sender field, so an unflagged open conversation shows NO
 * badge rather than guessing "Waiting on customer".
 */
export function isWaitingOnCustomer(conversation: Conversation): boolean {
  const sender = conversation.last_message_sender;
  return typeof sender === "string" && sender.length > 0 && sender !== "customer";
}

/**
 * Thread header status badge: needs reply (amber), waiting (navy, only when
 * proven we sent last), resolved (green), archived, blocked (red). A plain
 * open conversation has no badge.
 */
export function threadBadgeModel(conversation: Conversation, t: TFunction): StatusBadgeModel | null {
  if (isOptedOut(conversation)) return { key: "blocked", label: t("inbox.status.blocked"), tone: "blocked" };
  if (conversation.status === "archived") return { key: "archived", label: t("inbox.status.archived"), tone: "plain" };
  if (conversation.status === "closed") return { key: "resolved", label: t("inbox.tabClosed"), tone: "resolved" };
  if (needsReply(conversation)) return { key: "needs", label: t("inbox.needsReplyBadge"), tone: "needs" };
  if (isWaitingOnCustomer(conversation)) return { key: "wait", label: t("inbox.status.waiting"), tone: "wait" };
  return null;
}

/**
 * Row badge. Hidden inside a tab where every row would share it; only real
 * exceptions (a blocked customer) still surface there.
 */
export function rowBadgeModel(
  conversation: Conversation,
  tab: string,
  t: TFunction,
): StatusBadgeModel | null {
  if (isOptedOut(conversation)) {
    return { key: "blocked", label: t("inbox.status.blocked"), tone: "blocked" };
  }
  if (tab !== "all") return null;
  return threadBadgeModel(conversation, t);
}
