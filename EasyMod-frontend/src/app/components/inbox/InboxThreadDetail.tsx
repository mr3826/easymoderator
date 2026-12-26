/**
 * InboxThreadDetail — centre column of the 3-column inbox workspace.
 * 56px header (never grows), at most one 36px status line, grouped messages
 * with date separators, and a pinned composer as a sibling of the transcript.
 */
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Bot, User, CheckCircle2, Check, Loader2, UserCheck, AlertTriangle,
  ArrowLeft, ArrowUp, FileText, RotateCcw, PanelRight, RefreshCw, ShoppingBag, Volume2,
  History, Paperclip, MoreHorizontal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { apiClient } from "@/api";
import { convertCheckoutSession } from "@/api/domains/inbox";
import type {
  ActiveCheckoutSessionSummary,
  AiReplyMode,
  Conversation,
  Message,
  MessageAttachment,
  MessageDeliveryState,
  MessageMetadata,
  ProductCardMetadata,
  ResponseTemplate,
  SuggestionVisibility,
} from "@/api/types/conversation";
import { InboxComposer } from "./InboxComposer";
import type { Opportunity } from "@/api/types/customer-intelligence";
import { EmButton } from "../dashboard/EmButton";
import { authService } from "@/app/lib/auth";
import { useDialogFocus } from "./useDialogFocus";
import type { ReplyWindowState } from "./replyWindow";
import type { InboxNarrative } from "./derive";
import { cn } from "../ui/utils";
import { CustomerAvatar } from "./InboxThreadList";
import {
  ROW_TONE_CLASS,
  conversationPageLabel,
  conversationRowName,
  formatDayLabel,
  formatDhakaClock,
  isOutboundSender,
  threadBadgeModel,
} from "./inboxUi";
import { buildMessageGroups, type MessageGroup } from "./inboxGroups";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function isValidMediaUrl(url: unknown): url is string {
  if (typeof url !== "string" || !url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeProductCards(value: MessageMetadata["product_card"]): ProductCardMetadata[] {
  const cards = Array.isArray(value) ? value : value ? [value] : [];
  return cards.filter((card): card is ProductCardMetadata => Boolean(card && typeof card === "object")).slice(0, 3);
}

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

function AttachmentImage({
  url,
  alt,
  className,
  fallbackLabel,
  retryLabel,
}: {
  url: string;
  alt: string;
  className: string;
  fallbackLabel: string;
  retryLabel?: string;
}) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  if (failed) {
    return (
      <div role="status" className="inline-flex items-center gap-2 text-xs italic opacity-80">
        <span>{fallbackLabel}</span>
        {retryLabel && (
          <button
            type="button"
            onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}
            className="not-italic font-medium text-em-violet-700 underline"
          >
            {retryLabel}
          </button>
        )}
      </div>
    );
  }
  return (
    <img
      key={attempt}
      src={url}
      alt={alt}
      className={className}
      onError={() => setFailed(true)}
    />
  );
}

function AttachmentAudio({
  url,
  label,
  fallbackLabel,
  openLabel,
  isAgent,
}: {
  url: string;
  label: string;
  fallbackLabel: string;
  openLabel: string;
  isAgent: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div role="status" className={cn("inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs", isAgent ? "bg-white/10 text-white" : "bg-em-bg-muted text-em-text-secondary")}>
        <Volume2 className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{fallbackLabel}</span>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className={cn("underline", isAgent ? "text-em-sunlight-300" : "text-em-violet-700")}
        >
          {openLabel}
        </a>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-xs opacity-80">
        <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{label}</span>
      </div>
      <audio
        controls
        preload="none"
        src={url}
        aria-label={label}
        className="max-w-full"
        onError={() => setFailed(true)}
      />
    </div>
  );
}

function getDeliveryState(message: Message): MessageDeliveryState | null {
  const explicit = message.delivery_state || message.metadata?.delivery_state;
  if (explicit) return explicit;
  if (message.metadata?.delivered === true
    && (message.provider_message_id || message.metadata?.provider_message_id || message.metadata?.provider_send_confirmed === true)) {
    return "SENT";
  }
  return null;
}

function isProviderConfirmed(message: Message): boolean {
  const state = getDeliveryState(message);
  return (state === "SENT" || state === "DELIVERED")
    && Boolean(
      message.provider_message_id
      || message.metadata?.provider_message_id
      || message.metadata?.provider_send_confirmed === true,
    );
}

function isReviewableSuggestion(message: Message): boolean {
  if (message.sender !== "ai" || isProviderConfirmed(message)) return false;
  const state = getDeliveryState(message);
  const visibility = message.metadata?.suggestion_visibility as SuggestionVisibility | undefined;
  if (state === "DISMISSED" || visibility === "HIDDEN_DISMISSED") return false;
  if (state === "GENERATING" || state === "SEND_PENDING") return false;
  return visibility === "VISIBLE_DRAFT_REVIEW"
    || visibility === "VISIBLE_HITL_REVIEW"
    || visibility === "VISIBLE_MERCHANT_REQUESTED"
    || state === "DRAFT_READY"
    || (state === "HELD" && [
      "low_confidence",
      "human_active",
      "ai_paused",
      "channel_disconnected",
      "mode_changed",
      "policy_blocked",
      "provider_send_failed",
    ].includes(String(message.metadata?.held_reason)))
    || (state === null && message.metadata?.delivered === false && [
      "draft_mode",
      "low_confidence",
      "human_active",
      "ai_paused",
      "channel_disconnected",
      "mode_changed",
      "policy_blocked",
      "provider_send_failed",
    ].includes(String(message.metadata?.held_reason)));
}

function isFailedDelivery(message: Message): boolean {
  const show = isOutboundSender(message.sender);
  const raw = String(message.metadata?.delivery_status || "").toLowerCase();
  return show && (getDeliveryState(message) === "FAILED" || raw === "failed");
}

/**
 * Retry is offered ONLY when the server explicitly confirmed the provider send
 * was NOT attempted (`metadata.provider_send_attempted === false`). When the
 * flag is `true` or missing (for example a client timeout after the server may
 * already have sent the message), the outcome is unknown: show the uncertain
 * notice and NO Retry button.
 *
 * Note: the failed message projection does not expose the original send's
 * Idempotency-Key (the backend strips `send_idempotency_key`), so a
 * replay-reusing retry is not possible from the bubble today. The composer's
 * own re-send of the same draft does reuse its original key.
 */
function isRetrySafeDelivery(message: Message): boolean {
  return message.metadata?.provider_send_attempted === false;
}

// ─── MessageBubble ───────────────────────────────────────────────────────────

const MessageBubble = memo(function MessageBubble({
  message,
}: {
  message: Message;
}) {
  const { t } = useTranslation();
  const outbound = isOutboundSender(message.sender);
  const failed = isFailedDelivery(message);
  const replyTo = message.reply_to || message.metadata?.reply_to;
  const attachments = Array.isArray(message.metadata?.attachments)
    ? message.metadata.attachments
    : [];
  // Imported past-chat attachments were never downloaded; render placeholders
  // from their stored type/name metadata instead of trying to load media URLs.
  const importedAttachments = message.is_history_import === true
    && Array.isArray(message.metadata?.attachments)
    ? message.metadata.attachments
    : [];
  const productCards = normalizeProductCards(message.metadata?.product_card);
  const bubbleEvidenceSignal = message.sender === "ai" && isProviderConfirmed(message)
    ? deriveConfidenceSignal(message.metadata)
    : null;

  const bubbleClass = cn(
    "max-w-[min(76%,560px)] px-3 py-2 text-[14.5px] leading-[1.6] shadow-[0_1px_2px_rgba(11,18,34,0.04)]",
    outbound
      ? failed
        ? "rounded-[14px] rounded-br-[5px] border border-em-danger-700 bg-em-bg-surface text-em-text-primary"
        : "rounded-[14px] rounded-br-[5px] border border-em-violet-700 bg-em-violet-700 text-white"
      : "rounded-[14px] rounded-bl-[5px] border border-em-border bg-em-bg-surface text-em-text-primary",
  );
  const subtle = failed ? "text-em-text-secondary" : outbound ? "text-white/85" : "text-em-text-secondary";
  const chip = failed ? "bg-em-bg-muted text-em-text-primary" : outbound ? "bg-white/10 text-white" : "bg-em-bg-muted text-em-text-primary";
  const linkTone = failed ? "text-em-violet-700" : outbound ? "text-em-sunlight-300" : "text-em-violet-700";

  return (
    <div
      data-direction={outbound ? "out" : "in"}
      data-failed={failed ? "true" : undefined}
      className={bubbleClass}
    >
      {replyTo && (
        <div className={cn("mb-2 rounded-lg border-l-2 px-2.5 py-1.5 text-xs opacity-90", failed ? "border-em-border-strong bg-em-bg-muted" : outbound ? "border-white/40 bg-black/10" : "border-em-border-strong bg-em-bg-muted")}>
          <span className="font-semibold">{t("inbox.replyingTo")}: </span>
          {replyTo.status === "resolved"
            ? replyTo.message_type === "image"
              ? t("inbox.media.imageTag")
              : replyTo.message_type === "file"
              ? replyTo.file_name
                ? t("inbox.media.fileTagWithName", { name: replyTo.file_name })
                : t("inbox.media.fileTag")
              : replyTo.content || t("inbox.media.previousMessage")
            : t("inbox.media.previousMessage")}
        </div>
      )}

      {productCards.length > 0 ? (
        <div
          data-testid="message-product-card"
          className={cn("space-y-2 rounded-xl border p-2.5", chip)}
        >
          {productCards.map((card, index) => (
            <div key={`${card.product_id || card.title || "product"}-${index}`} className={index > 0 ? "border-t border-current/10 pt-2" : ""}>
              {isValidMediaUrl(card.image_url) && (
                <AttachmentImage
                  url={card.image_url}
                  alt={card.title || t("inbox.media.attachment")}
                  className="max-h-40 w-full rounded-lg object-cover"
                  fallbackLabel={t("inbox.attachmentUnavailable")}
                  retryLabel={t("inbox.retry")}
                />
              )}
              <p className="text-sm font-semibold">{card.title || message.content}</p>
              {card.subtitle && <p className={cn("text-xs", subtle)}>{card.subtitle}</p>}
            </div>
          ))}
        </div>
      ) : message.metadata?.attachment_available === false ? (
        <span role="status" className={cn("text-sm italic", subtle)}>
          {t("inbox.attachmentUnavailable")}
        </span>
      ) : importedAttachments.length > 0 ? (
        <div className="space-y-2" data-testid="history-import-attachment-placeholder">
          {importedAttachments.map((attachment: { type?: string | null; name?: string | null }, index: number) => {
            const type = String(attachment?.type || "file").toLowerCase();
            const label = type === "image"
              ? t("inbox.media.imageTag")
              : type === "video"
                ? t("inbox.media.video")
                : type === "audio"
                  ? t("inbox.media.voiceMessage")
                  : t("inbox.media.attachment");
            return (
              <div key={`history-attachment-${type}-${index}`} className={cn("inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm", chip)}>
                <Paperclip className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {attachment?.name
                    ? t("inbox.historyImport.attachmentPlaceholderNamed", { type: label, name: attachment.name })
                    : t("inbox.historyImport.attachmentPlaceholder", { type: label })}
                </span>
              </div>
            );
          })}
        </div>
      ) : attachments.length > 0 ? (
        <div className="space-y-2">
          {attachments.map((attachment: MessageAttachment, index: number) => {
            const type = String(attachment?.type || "").toLowerCase();
            const url = attachment?.url;
            const label = type === "image"
              ? t("inbox.media.inlineImage")
              : type === "video"
              ? t("inbox.media.video")
              : type === "audio"
              ? t("inbox.media.voiceMessage")
              : type === "sticker"
              ? t("inbox.media.sticker")
              : type === "file"
              ? attachment?.name || t("inbox.media.attachment")
              : t("inbox.media.attachment");

            if (type === "image") {
              return (
                <div key={`${type}-${index}`}>
                  {isValidMediaUrl(url) ? (
                    <AttachmentImage
                      url={url}
                      alt={attachment?.name || t("inbox.media.inlineImage")}
                      className="max-w-xs rounded-xl border border-black/5"
                      fallbackLabel={t("inbox.attachmentUnavailable")}
                      retryLabel={t("inbox.retry")}
                    />
                  ) : (
                    <span className={cn("text-sm italic", subtle)}>{t("inbox.media.inlineImage")}</span>
                  )}
                </div>
              );
            }

            if (type === "audio" && isValidMediaUrl(url)) {
              return (
                <AttachmentAudio
                  key={`${type}-${index}`}
                  url={url}
                  label={label}
                  fallbackLabel={t("inbox.media.voiceUnavailable")}
                  openLabel={t("inbox.media.open")}
                  isAgent={outbound && !failed}
                />
              );
            }

            return (
              <div key={`${type}-${index}`} className={cn("inline-flex items-center gap-2 rounded-lg px-3 py-2", chip)}>
                <FileText className="h-4 w-4" aria-hidden="true" />
                <span className="text-sm">{label}</span>
                {isValidMediaUrl(url) && (
                  <a href={url} target="_blank" rel="noreferrer" className={cn("text-xs underline", linkTone)}>
                    {t("inbox.media.open")}
                  </a>
                )}
              </div>
            );
          })}
        </div>
      ) : message.message_type === "image" ? (
        <div>
          {isValidMediaUrl(message.metadata?.image_url) ? (
            <AttachmentImage
              url={message.metadata.image_url}
              alt={t("inbox.media.attachment")}
              className="max-w-xs rounded-xl border border-black/5"
              fallbackLabel={t("inbox.attachmentUnavailable")}
              retryLabel={t("inbox.retry")}
            />
          ) : (
            <span className={cn("text-sm italic", subtle)}>{t("inbox.media.imageTag")}</span>
          )}
        </div>
      ) : message.message_type === "file" ? (
        message.metadata?.media_kind === "audio" && isValidMediaUrl(message.metadata?.audio_url || message.metadata?.file_url) ? (
          <AttachmentAudio
            url={(message.metadata.audio_url || message.metadata.file_url)!}
            label={t("inbox.media.voiceMessage")}
            fallbackLabel={t("inbox.media.voiceUnavailable")}
            openLabel={t("inbox.media.open")}
            isAgent={outbound && !failed}
          />
        ) : (
          <div className="space-y-2">
            <div className={cn("inline-flex items-center gap-2 rounded-lg px-3 py-2", chip)}>
              <FileText className="h-4 w-4" aria-hidden="true" />
              <span className="text-sm">
                {message.metadata?.file_name || message.content || t("inbox.media.attachment")}
              </span>
            </div>
            {isValidMediaUrl(message.metadata?.file_url) && (
              <a
                href={message.metadata.file_url}
                download={message.metadata?.file_name || "attachment"}
                className={cn("inline-block text-xs underline", linkTone)}
              >
                {t("inbox.media.downloadFile")}
              </a>
            )}
          </div>
        )
      ) : (
        <p className="whitespace-pre-wrap break-words">{message.content}</p>
      )}
      {bubbleEvidenceSignal && bubbleEvidenceSignal.key !== CONFIDENCE_SIGNAL_KEYS.notRecorded && (
        <p
          className={cn("mt-1 text-xs", failed ? "text-em-text-secondary" : "text-white/80")}
          data-testid="ai-confidence-evidence"
          aria-label={t("inbox.confidenceSignal.evidenceSignalLabel")}
        >
          {t(bubbleEvidenceSignal.key)}
        </p>
      )}
    </div>
  );
});

// ─── Confidence signal ───────────────────────────────────────────────────────

/**
 * Evidence signal for an AI draft. Server codes are SCREAMING_SNAKE; the display
 * keys are camelCase literals so the translation-coverage test can verify both
 * locales. Never build a `t()` key by interpolation (same rule as
 * REPLY_REASON_LABEL_KEYS). The numeric score is deliberately not shown.
 */
const CONFIDENCE_SIGNAL_KEYS = {
  verified: "inbox.confidenceSignal.verified",
  grounded: "inbox.confidenceSignal.grounded",
  knowledgeUnavailable: "inbox.confidenceSignal.knowledgeUnavailable",
  noEvidence: "inbox.confidenceSignal.noEvidence",
  retrievalFailed: "inbox.confidenceSignal.retrievalFailed",
  review: "inbox.confidenceSignal.review",
  safeFallback: "inbox.confidenceSignal.safeFallback",
  notRecorded: "inbox.confidenceSignal.notRecorded",
} as const;

type ConfidenceSignalTier = "success" | "warning" | "danger" | "neutral";

function deriveConfidenceSignal(
  meta: MessageMetadata | undefined
): { key: string; tier: ConfidenceSignalTier } {
  const raw = meta?.reply_evidence?.reasons;
  const codes = Array.isArray(raw) ? raw : [];
  const has = (code: string) => codes.includes(code);

  if (meta?.delivery_source === "DRAFT_APPROVAL") {
    return { key: CONFIDENCE_SIGNAL_KEYS.notRecorded, tier: "neutral" };
  }
  if (has("RETRIEVAL_FAILED")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.retrievalFailed, tier: "danger" };
  }
  if (has("RAG_UNAVAILABLE") || has("RAG_TIMEOUT")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.knowledgeUnavailable, tier: "danger" };
  }
  if (has("SAFE_COPY_DELIVERED")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.safeFallback, tier: "warning" };
  }
  if (has("NO_EVIDENCE") || has("KNOWLEDGE_NOT_FOUND")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.noEvidence, tier: "warning" };
  }
  if (has("GROUNDING_VIOLATIONS") || has("PRODUCT_NOT_FOUND") || has("INVALID_FAQ_SCORE")
    || has("EVIDENCE_MISSING") || has("EVIDENCE_INVALID") || has("COMPUTATION_FAILED")
    || has("FAQ_PARTIAL_MATCH") || has("EMPTY_COMPLETION") || has("SUPPRESSED")
    || has("GROUNDING_DECISION_MISSING") || has("GROUNDING_DECISION_INVALID")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.review, tier: "warning" };
  }
  // A deterministic order-flow reply is authored from system-owned state.
  if (meta?.reply_evidence?.provenance === "deterministic" && has("ORDER_FLOW")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.verified, tier: "neutral" };
  }
  if (has("GROUNDED")) {
    return { key: CONFIDENCE_SIGNAL_KEYS.grounded, tier: "neutral" };
  }
  // Messages written before the evidence score existed carry no signal.
  return { key: CONFIDENCE_SIGNAL_KEYS.notRecorded, tier: "neutral" };
}

// ─── InboxThreadDetail ───────────────────────────────────────────────────────

interface InboxThreadDetailProps {
  selectedConversation: Conversation;
  aiReplyMode: AiReplyMode;
  aiReplyStatus: "processing" | "sent" | "failed" | null;
  messages: Message[];
  loadingMessages: boolean;
  hasMoreMessages: boolean;
  loadingMoreMessages: boolean;
  togglingHITL: boolean;
  resolvingConversation: boolean;
  planFeaturesAdvancedAI: boolean;
  showResolveDialog: boolean;
  resolveNote: string;
  dismissedSuggestionId: string | null;
  templates: ResponseTemplate[];
  quickReplyTemplates: ResponseTemplate[];
  loadingTemplates: boolean;
  messagesEndRef: React.RefObject<HTMLDivElement>;
  is24hExpired: boolean;
  is24hWarning: boolean;
  /** Single-source live 24h window (latest customer inbound); ticks while open. */
  replyWindow?: ReplyWindowState;
  customerOptedOut?: boolean;
  interactionChoicesEnabled?: boolean;
  activeCheckoutSession?: ActiveCheckoutSessionSummary | null;
  regeneratingDraft?: boolean;
  onRegenerateDraft?: (dismissMessageId?: string | null) => void | Promise<void | string | null>;
  onCheckoutConverted?: () => void;
  mobilePanelOpen: boolean;
  onMobileBack: () => void;
  onToggleHITL: () => void;
  onResolve: () => void;
  onLoadOlderMessages: () => void;
  onDismissSuggestion: (msgId: string) => void | Promise<void>;
  /** P+01: authoritative opportunity state changed from within the inbox strip. */
  onOpportunityChanged?: (opportunity: Opportunity) => void;
  onSetShowResolveDialog: (show: boolean) => void;
  onSetResolveNote: (note: string) => void;
  /** MW-V1: toggle the customer-context panel (pinned column / drawer). */
  onToggleContext?: () => void;
  contextOpen?: boolean;
  /** Guardrails narrative + sync evidence for the context column's rail. */
  narrative?: InboxNarrative;
  lastSyncAt?: number | null;
  sseConnected?: boolean;
  /** Unsent reply text kept per conversation. */
  draftText?: string;
  onDraftChange?: (text: string, conversationId?: string) => void;
  /** Pending send Idempotency-Key store kept above the per-chat composer. */
  getPendingDraftKey?: (conversationId: string, fingerprint: string) => string | undefined;
  setPendingDraftKey?: (conversationId: string, fingerprint: string, key: string) => void;
  clearPendingDraftKey?: (conversationId: string, fingerprint?: string) => void;
  onMessageSent: (message: Message) => void;
  // M06 R7 review #9: the originating conversation id travels with the failure so
  // a send that fails after an A→B thread switch clears A's indicator and never
  // writes into B's scope.
  onSendFailed: (error?: unknown, conversationId?: string) => void;
  onTemplatesChanged: () => Promise<void>;
}

/**
 * Per-conversation draft safety state. The reply-box text itself lives in the
 * parent draft map; this only records how that text relates to a held AI draft:
 *  - loadedDraftId: the box holds this draft (unedited or edited) → Send approves.
 *  - pendingOfferDraftId: a draft is ready but the box has the merchant's text.
 *  - undo: snapshot of the text replaced when the merchant confirmed loading.
 *  - newMessageNotice: an edited draft was kept after a newer customer message.
 */
interface ConvDraftSafetyState {
  loadedDraftId: string | null;
  loadedOriginalText: string | null;
  pendingOfferDraftId: string | null;
  undo: { text: string; restoreDraftId: string | null; restoreOriginalText: string | null } | null;
  newMessageNotice: boolean;
  /** Exact text sent to approveAiDraft for the loaded draft (kept across a network failure). */
  submittedText: string | null;
}

const EMPTY_DRAFT_SAFETY: ConvDraftSafetyState = {
  loadedDraftId: null,
  loadedOriginalText: null,
  pendingOfferDraftId: null,
  undo: null,
  newMessageNotice: false,
  submittedText: null,
};

export function InboxThreadDetail({
  selectedConversation,
  aiReplyMode,
  aiReplyStatus,
  messages,
  loadingMessages,
  hasMoreMessages,
  loadingMoreMessages,
  togglingHITL,
  resolvingConversation,
  planFeaturesAdvancedAI,
  showResolveDialog,
  resolveNote,
  dismissedSuggestionId,
  templates,
  quickReplyTemplates,
  loadingTemplates,
  messagesEndRef,
  is24hExpired,
  replyWindow,
  customerOptedOut = false,
  interactionChoicesEnabled = false,
  activeCheckoutSession = null,
  regeneratingDraft = false,
  onRegenerateDraft,
  onCheckoutConverted,
  mobilePanelOpen,
  onMobileBack,
  onToggleHITL,
  onResolve,
  onLoadOlderMessages,
  onDismissSuggestion,
  onSetShowResolveDialog,
  onSetResolveNote,
  onToggleContext,
  contextOpen,
  draftText,
  onDraftChange,
  getPendingDraftKey,
  setPendingDraftKey,
  clearPendingDraftKey,
  onMessageSent,
  onSendFailed,
  onTemplatesChanged,
}: InboxThreadDetailProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || "en";
  const [convertingCheckout, setConvertingCheckout] = useState(false);
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);
  const retryInFlightRef = useRef(new Set<string>());
  const retryIdempotencyKeysRef = useRef(new Map<string, string>());
  const selectedConversationIdRef = useRef(selectedConversation.id);
  selectedConversationIdRef.current = selectedConversation.id;
  const resolveDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(resolveDialogRef, showResolveDialog);

  // Draft safety state is keyed per conversation so switching chats (or a slow
  // draft load finishing for another chat) can never leak text or overwrite it.
  const draftSafetyRef = useRef<Record<string, ConvDraftSafetyState>>({});
  const [, setDraftSafetyTick] = useState(0);
  const [internalDraftByConv, setInternalDraftByConv] = useState<Record<string, string>>({});
  const externalDraftControlled = draftText !== undefined;
  const effectiveDraftText = externalDraftControlled
    ? draftText
    : (internalDraftByConv[selectedConversation.id] ?? "");
  const draftTextRef = useRef(effectiveDraftText);
  draftTextRef.current = effectiveDraftText;
  const draftTextByConvRef = useRef<Record<string, string>>({});
  draftTextByConvRef.current[selectedConversation.id] = effectiveDraftText;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const updateDraftSafety = (
    convId: string,
    updater: Partial<ConvDraftSafetyState> | ((current: ConvDraftSafetyState) => ConvDraftSafetyState),
  ) => {
    const current = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
    const next = typeof updater === "function" ? updater(current) : { ...current, ...updater };
    draftSafetyRef.current = { ...draftSafetyRef.current, [convId]: next };
    setDraftSafetyTick((tick) => tick + 1);
  };
  const clearDraftSafety = (convId: string) => updateDraftSafety(convId, EMPTY_DRAFT_SAFETY);
  // Text updates are always addressed to an explicit conversation id so a
  // stale composer from a previous chat can clear only its own chat's box.
  const applyDraftTextForConversation = (convId: string, text: string) => {
    draftTextByConvRef.current = { ...draftTextByConvRef.current, [convId]: text };
    if (selectedConversationIdRef.current === convId) {
      draftTextRef.current = text;
    }
    if (externalDraftControlled) {
      onDraftChangeRef.current?.(text, convId);
    } else {
      setInternalDraftByConv((prev) => ({ ...prev, [convId]: text }));
      onDraftChangeRef.current?.(text, convId);
    }
  };
  const handleComposerDraftChange = (text: string, conversationId?: string) => {
    const convId = conversationId ?? selectedConversationIdRef.current;
    draftTextByConvRef.current = { ...draftTextByConvRef.current, [convId]: text };
    if (selectedConversationIdRef.current === convId) {
      draftTextRef.current = text;
    }
    if (!externalDraftControlled) {
      setInternalDraftByConv((prev) => ({ ...prev, [convId]: text }));
    }
    onDraftChangeRef.current?.(text, convId);
  };

  // Container measurement: the header collapses extra actions into "⋯" when
  // the thread column itself is narrow (< 460px), independent of the viewport.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [threadWidth, setThreadWidth] = useState(0);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setThreadWidth(el.clientWidth || 0);
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const compactHeader = threadWidth > 0 && threadWidth <= 460;

  const rowName = conversationRowName(selectedConversation, t);
  const displayName = rowName.suffix ? `${rowName.primary} · ${rowName.suffix}` : rowName.primary;
  const pageLabel = conversationPageLabel(selectedConversation);
  const headerBadge = threadBadgeModel(selectedConversation, t);

  // The page name in the header's second line is hidden when it cannot fit
  // next to the status badge (e.g. 390px phone header) instead of showing a
  // clipped fragment. Measured against the real label width.
  const metaRowRef = useRef<HTMLDivElement | null>(null);
  const badgeRef = useRef<HTMLSpanElement | null>(null);
  const pageMeasureRef = useRef<HTMLSpanElement | null>(null);
  const [pageLabelFits, setPageLabelFits] = useState(true);
  useLayoutEffect(() => {
    const row = metaRowRef.current;
    if (!row) return;
    const recompute = () => {
      const measure = pageMeasureRef.current;
      if (!measure) return;
      const rowWidth = row.clientWidth;
      const naturalWidth = measure.getBoundingClientRect().width;
      if (rowWidth === 0 && naturalWidth === 0) {
        setPageLabelFits(true);
        return;
      }
      const badgeWidth = badgeRef.current ? badgeRef.current.getBoundingClientRect().width + 6 : 0;
      setPageLabelFits(naturalWidth <= rowWidth - badgeWidth + 0.5);
    };
    recompute();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(recompute);
      observer.observe(row);
      if (badgeRef.current) observer.observe(badgeRef.current);
    }
    window.addEventListener("resize", recompute);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", recompute);
    };
  }, [threadWidth, pageLabel, headerBadge?.label, lang, selectedConversation.id]);

  const threadMessages = messages.filter(
    (m) => !m.conversation_id || m.conversation_id === selectedConversation.id,
  );
  const heldAiMsg =
    [...threadMessages].reverse().find((m) => isReviewableSuggestion(m)) ?? null;
  const heldMeta = heldAiMsg?.metadata as MessageMetadata | undefined;
  const aiSuggestion = heldAiMsg?.ai_suggestion || heldAiMsg?.content || "";
  const lastCustomerMsg = [...threadMessages].reverse().find((m) => m.sender === "customer") ?? null;
  const lastAgentMsg = [...threadMessages].reverse().find((m) => m.sender === "agent") ?? null;
  const lastConfirmedAiMsg = [...threadMessages].reverse().find(
    (m) => m.sender === "ai" && isProviderConfirmed(m),
  ) ?? null;
  const customerSentAfterAgent =
    lastCustomerMsg &&
    (!lastAgentMsg || new Date(lastCustomerMsg.created_at) > new Date(lastAgentMsg.created_at)) &&
    (!lastConfirmedAiMsg || new Date(lastCustomerMsg.created_at) > new Date(lastConfirmedAiMsg.created_at));

  // M05 INB-04: a draft created BEFORE the latest customer message is
  // SUPERSEDED and must never be accidentally approved.
  const isDraftSuperseded = Boolean(
    heldAiMsg
    && lastCustomerMsg
    && new Date(lastCustomerMsg.created_at).getTime() > new Date(heldAiMsg.created_at).getTime()
    && heldAiMsg.id !== dismissedSuggestionId
    && customerSentAfterAgent,
  );
  const hasAiSuggestion =
    !!aiSuggestion &&
    heldAiMsg?.id !== dismissedSuggestionId &&
    !!customerSentAfterAgent &&
    !isDraftSuperseded;
  const isLowConfidence = hasAiSuggestion && heldMeta?.held_reason === "low_confidence";
  const isAiActive =
    aiReplyMode === "AUTO" &&
    selectedConversation.status !== "closed" &&
    selectedConversation.hitl !== true &&
    aiReplyStatus === "processing";
  const replyStatusLabel =
    aiReplyMode === "AUTO" && selectedConversation.status !== "closed" && aiReplyStatus === "processing" && selectedConversation.hitl !== true
      ? t("inbox.status.processing")
      : aiReplyMode === "AUTO" && aiReplyStatus === "sent"
      ? t("inbox.status.sent")
      : aiReplyMode === "AUTO" && aiReplyStatus === "failed"
      ? t("inbox.status.failed")
      : null;

  const providerSendFailed = getDeliveryState(heldAiMsg || ({} as Message)) === "FAILED"
    || heldMeta?.held_reason === "provider_send_failed";
  // MW-V1 §11.1: a policy-blocked candidate gets the same blocked treatment
  // as a provider failure (no misleading re-send affordance) with its own
  // truthful copy — the stored reason class only, never an invented cause.
  const isPolicyBlocked = heldMeta?.held_reason === "policy_blocked";
  const messagingBlocked = providerSendFailed || isPolicyBlocked;

  const transcriptMessages = messages.filter((message) => (
    message.is_transcript_message !== false
    && (message.sender !== "ai" || isProviderConfirmed(message))
  ));
  const transcriptGroups = buildMessageGroups(transcriptMessages);

  const aiDraftBlockedMessage = messagingBlocked
    ? t(isPolicyBlocked && !providerSendFailed ? "inbox.status.policyBlocked" : "inbox.status.providerBlocked")
    : null;

  const activeDraftId = planFeaturesAdvancedAI && hasAiSuggestion && heldAiMsg ? heldAiMsg.id : null;
  const activeDraftText = activeDraftId ? aiSuggestion : "";
  const currentDraftSafety = draftSafetyRef.current[selectedConversation.id] ?? EMPTY_DRAFT_SAFETY;

  // Rule 1/2/3: a held AI draft is loaded automatically ONLY into an empty box.
  // If the box has merchant text, keep it and offer the draft; if a loaded draft
  // was edited and a newer customer message arrives, keep the text and mark it
  // as a normal reply. Never clear text here except an unedited stale draft.
  useLayoutEffect(() => {
    if (!planFeaturesAdvancedAI) return;
    const convId = selectedConversation.id;
    if (heldAiMsg?.conversation_id && heldAiMsg.conversation_id !== convId) return;
    const activeId = activeDraftId;
    // While a thread is loading/switching (messages temporarily empty), keep
    // the saved draft mode and text; only an actual message update may clear it.
    if (loadingMessages && !activeId) return;
    const state = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
    const boxText = draftTextByConvRef.current[convId] ?? draftTextRef.current;
    if (activeId) {
      if (state.loadedDraftId === activeId || state.pendingOfferDraftId === activeId) return;
      const hadLoadedDraft = state.loadedDraftId !== null;
      const loadedDraftEdited = hadLoadedDraft
        && (state.loadedOriginalText === null || boxText.trim() !== state.loadedOriginalText.trim());
      const boxEmpty = boxText.trim() === "";
      // An unedited old AI draft may be replaced by a fresh draft; merchant
      // text (including an edited draft) is never replaced automatically.
      if (boxEmpty || (hadLoadedDraft && !loadedDraftEdited)) {
        updateDraftSafety(convId, {
          loadedDraftId: activeId,
          loadedOriginalText: activeDraftText,
          pendingOfferDraftId: null,
          undo: null,
          newMessageNotice: false,
          submittedText: null,
        });
        applyDraftTextForConversation(convId, activeDraftText);
      } else {
        updateDraftSafety(convId, {
          loadedDraftId: null,
          loadedOriginalText: null,
          pendingOfferDraftId: activeId,
          undo: null,
          newMessageNotice: false,
          submittedText: null,
        });
      }
      return;
    }
    if (state.loadedDraftId) {
      const loadedMessage = threadMessages.find((m) => m.id === state.loadedDraftId);
      const loadedDeliveryState = loadedMessage ? getDeliveryState(loadedMessage) : null;
      const loadedDraftAccepted = loadedDeliveryState === "SENT"
        || loadedDeliveryState === "DELIVERED"
        || loadedDeliveryState === "SEND_PENDING";
      if (loadedDraftAccepted) {
        // Duplicate-safety: the loaded draft (or the exact text submitted for
        // approval) was actually sent — by this send, by a retry, or by a
        // teammate. Clear that text; keep any different text the merchant typed.
        const original = state.loadedOriginalText ?? "";
        const submitted = state.submittedText;
        const matchesDraft = boxText.trim() === original.trim();
        const matchesSubmitted = submitted !== null && boxText.trim() === submitted.trim();
        if (matchesDraft || matchesSubmitted) {
          applyDraftTextForConversation(convId, "");
        }
        updateDraftSafety(convId, {
          loadedDraftId: null,
          loadedOriginalText: null,
          pendingOfferDraftId: null,
          undo: null,
          newMessageNotice: false,
          submittedText: null,
        });
        return;
      }
      if (isDraftSuperseded) {
        const original = state.loadedOriginalText ?? "";
        const edited = boxText.trim() !== original.trim();
        if (edited) {
          // Rule 2: edited draft → keep text, say a new message arrived, send as normal reply.
          updateDraftSafety(convId, {
            loadedDraftId: null,
            loadedOriginalText: null,
            pendingOfferDraftId: null,
            undo: null,
            newMessageNotice: true,
            submittedText: null,
          });
        } else {
          updateDraftSafety(convId, EMPTY_DRAFT_SAFETY);
          applyDraftTextForConversation(convId, "");
        }
        return;
      }
      // Draft was sent, dismissed or became unavailable: reset mode only.
      // Send owns snapshot-based clearing; anything typed meanwhile stays.
      updateDraftSafety(convId, {
        loadedDraftId: null,
        loadedOriginalText: null,
        pendingOfferDraftId: null,
        undo: null,
        submittedText: null,
      });
      return;
    }
    if (state.pendingOfferDraftId) {
      updateDraftSafety(convId, {
        pendingOfferDraftId: null,
        undo: null,
        newMessageNotice: false,
        submittedText: null,
      });
    }
  }, [
    planFeaturesAdvancedAI,
    loadingMessages,
    selectedConversation.id,
    activeDraftId,
    activeDraftText,
    isDraftSuperseded,
    heldAiMsg?.conversation_id,
  ]);

  // An offered draft becomes loadable automatically once the box is empty
  // (e.g. the merchant cleared their own text) — still never replaces text.
  useEffect(() => {
    if (!planFeaturesAdvancedAI) return;
    const convId = selectedConversation.id;
    if (heldAiMsg?.conversation_id && heldAiMsg.conversation_id !== convId) return;
    if (!activeDraftId) return;
    const state = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
    if (state.pendingOfferDraftId === activeDraftId && effectiveDraftText.trim() === "") {
      updateDraftSafety(convId, {
        loadedDraftId: activeDraftId,
        loadedOriginalText: activeDraftText,
        pendingOfferDraftId: null,
        undo: null,
        newMessageNotice: false,
        submittedText: null,
      });
      applyDraftTextForConversation(convId, activeDraftText);
    }
  }, [
    effectiveDraftText,
    activeDraftId,
    activeDraftText,
    planFeaturesAdvancedAI,
    selectedConversation.id,
    heldAiMsg?.conversation_id,
  ]);

  // Clear the "new message arrived" notice once the reply box is emptied
  // (after sending the kept text or deleting it manually).
  useEffect(() => {
    if (effectiveDraftText !== "") return;
    const convId = selectedConversation.id;
    if (draftSafetyRef.current[convId]?.newMessageNotice) {
      updateDraftSafety(convId, { newMessageNotice: false });
    }
  }, [effectiveDraftText, selectedConversation.id]);

  // ── Scroll handling: open at latest; keep position on new inbound while scrolled up
  const listRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const prevConversationRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const [showNewMessages, setShowNewMessages] = useState(false);

  const scrollToLatest = () => {
    const el = listRef.current;
    const end = messagesEndRef.current;
    if (end && typeof end.scrollIntoView === "function") {
      end.scrollIntoView({ block: "end" });
    } else if (el) {
      el.scrollTop = el.scrollHeight;
    }
    atBottomRef.current = true;
    setShowNewMessages(false);
  };

  useEffect(() => {
    if (loadingMessages) return;
    const convId = selectedConversation.id;
    const count = transcriptMessages.length;
    if (prevConversationRef.current !== convId) {
      prevConversationRef.current = convId;
      prevCountRef.current = count;
      atBottomRef.current = true;
      setShowNewMessages(false);
      scrollToLatest();
      return;
    }
    const prev = prevCountRef.current;
    prevCountRef.current = count;
    if (count > prev && count > 0) {
      const last = transcriptMessages[count - 1];
      if (last?.sender === "customer" && !atBottomRef.current) {
        setShowNewMessages(true);
      } else {
        scrollToLatest();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transcriptMessages, loadingMessages, selectedConversation.id]);

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
    atBottomRef.current = nearBottom;
    if (nearBottom && showNewMessages) setShowNewMessages(false);
  };

  // Send/Approve from the reply box. Unedited drafts use the approve endpoint;
  // edited drafts pass the new text to the same endpoint (edit-and-send), so
  // the approval record is always kept server-side.
  const handleApproveAiDraft = async (editedText?: string): Promise<void> => {
    if (!heldAiMsg) return;
    const conversationId = selectedConversation.id;
    const draftId = heldAiMsg.id;
    const safety = draftSafetyRef.current[conversationId];
    const submittedText = editedText
      ?? safety?.loadedOriginalText
      ?? heldAiMsg.ai_suggestion
      ?? heldAiMsg.content
      ?? "";
    if (safety?.loadedDraftId === draftId) {
      // Remember the exact submitted text even if the request fails with an
      // unknown outcome; a later SENT/DELIVERED/SEND_PENDING update uses it
      // to clear the box and prevent a duplicate createMessage.
      updateDraftSafety(conversationId, { submittedText });
    }
    try {
      const message = await apiClient.approveAiDraft(conversationId, draftId, editedText);
      onMessageSent(message.conversation_id ? message : { ...message, conversation_id: conversationId });
      if (getDeliveryState(message) === "FAILED" || message.metadata?.delivery_status === "failed") {
        toast.error(t("inbox.taskOutcome.replyFailed"));
      } else if (!isProviderConfirmed(message)) {
        toast.warning(t("inbox.taskOutcome.replyPending"));
      }
    } catch (err: unknown) {
      onSendFailed(err, conversationId);
      if (selectedConversationIdRef.current === conversationId) {
        toast.error((err as { message?: string })?.message || t("inbox.errors.sendSuggestionFailed"));
      }
      throw err;
    }
  };

  const handleConvertActiveCheckout = async () => {
    if (!activeCheckoutSession?.id || convertingCheckout) return;
    setConvertingCheckout(true);
    try {
      await convertCheckoutSession(activeCheckoutSession.id);
      toast.success(t("inbox.checkout.converted"));
      onCheckoutConverted?.();
    } catch (err: unknown) {
      toast.error((err as { message?: string })?.message || t("inbox.checkout.convertFailed"));
    } finally {
      setConvertingCheckout(false);
    }
  };

  /**
   * D-A3-5 retry idempotency semantics (pinned by InboxThreadDetail.retry.test):
   * one attempt per failed message in flight; stable idempotency key per
   * logical attempt; the key is released only when the server explicitly says
   * provider_send_attempted === false. Same-key replay is inert server-side.
   */
  const handleRetryMessage = async (failedMessage: Message) => {
    const messageId = failedMessage.id;
    // Defense in depth: never retry unless the server confirmed nothing was sent.
    if (!messageId || !isRetrySafeDelivery(failedMessage) || retryInFlightRef.current.has(messageId)) return;
    // Capture the originating chat: a retry response must update only that
    // chat's list preview/messages even after a switch.
    const targetConversationId = selectedConversation.id;
    retryInFlightRef.current.add(messageId);
    setRetryingMessageId(messageId);
    try {
      let idempotencyKey = retryIdempotencyKeysRef.current.get(messageId);
      if (!idempotencyKey) {
        idempotencyKey = typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        retryIdempotencyKeysRef.current.set(messageId, idempotencyKey);
        if (retryIdempotencyKeysRef.current.size > 50) {
          const oldest = retryIdempotencyKeysRef.current.keys().next().value;
          if (oldest) retryIdempotencyKeysRef.current.delete(oldest);
        }
      }
      const metadata = { ...(failedMessage.metadata || {}) };
      delete metadata.delivery_error;
      delete metadata.provider_message_id;
      delete metadata.provider_message_ids;
      const message = await apiClient.createMessage(targetConversationId, {
        content: failedMessage.content,
        sender: "agent",
        message_type: failedMessage.message_type,
        metadata: { ...metadata, delivery_status: "pending" },
      }, { idempotencyKey });
      const completedFailed =
        getDeliveryState(message) === "FAILED" || message.metadata?.delivery_status === "failed";
      if (completedFailed && message.metadata?.provider_send_attempted === false) {
        retryIdempotencyKeysRef.current.delete(messageId);
      }
      onMessageSent(message.conversation_id ? message : { ...message, conversation_id: targetConversationId });
      if (!isProviderConfirmed(message) && selectedConversationIdRef.current === targetConversationId) {
        toast.warning(t("inbox.taskOutcome.replyPending"));
      }
    } catch (err: unknown) {
      onSendFailed(undefined, targetConversationId);
      if (selectedConversationIdRef.current === targetConversationId) {
        toast.error((err as { message?: string })?.message || t("inbox.errors.retryFailed"));
      }
    } finally {
      retryInFlightRef.current.delete(messageId);
      setRetryingMessageId(null);
    }
  };

  // ── One status line at most, 36px: block first, then AI reply state, then takeover.
  const statusLine = customerOptedOut
    ? {
        testid: "inbox-opted-out-banner",
        tone: "bad" as const,
        icon: AlertTriangle,
        text: t("inbox.optedOutBanner"),
        role: "alert" as const,
      }
    : replyStatusLabel
      ? {
          testid: "inbox-reply-status",
          tone: "info" as const,
          icon: Bot,
          text: replyStatusLabel,
          role: undefined,
        }
      : selectedConversation.hitl
        ? {
            testid: "inbox-takeover-status",
            tone: "info" as const,
            icon: UserCheck,
            text: (() => {
              const myUserId = authService.getState().user?.id ?? null;
              const assigneeId = selectedConversation.assignee_id ?? selectedConversation.assignee?.id ?? null;
              if (assigneeId) {
                if (myUserId && String(assigneeId) === String(myUserId)) return t("inbox.agentBanner");
                const assigneeName = selectedConversation.assignee?.name?.trim() || t("inbox.context.owner.teammate");
                return t("inbox.agentBannerOther", { name: assigneeName });
              }
              return t("inbox.agentBannerUnassigned");
            })(),
            role: undefined,
          }
        : null;
  const StatusIcon = statusLine?.icon;

  const renderGroupMeta = (group: MessageGroup) => {
    const last = group.messages[group.messages.length - 1];
    const failedMsg = isFailedDelivery(last)
      ? last
      : [...group.messages].reverse().find((m) => isFailedDelivery(m)) ?? null;
    const showDelivery = group.outbound && !failedMsg;
    const rawStatus = String(last?.metadata?.delivery_status || "").toLowerCase();
    const state = last ? getDeliveryState(last) : null;
    const pending = showDelivery && (state === "SEND_PENDING" || rawStatus === "pending");
    const confirmed = showDelivery && last ? isProviderConfirmed(last) : false;
    const retrySafe = failedMsg ? isRetrySafeDelivery(failedMsg) : false;
    const tickEvidenceNote = confirmed
      && last?.sender === "ai"
      && deriveConfidenceSignal(last.metadata).key === CONFIDENCE_SIGNAL_KEYS.notRecorded
      ? t(CONFIDENCE_SIGNAL_KEYS.notRecorded)
      : null;
    const tickLabel = tickEvidenceNote
      ? `${t("inbox.deliveryStatus.sent")} · ${tickEvidenceNote}`
      : t("inbox.deliveryStatus.sent");

    return (
      <div className={cn(
        "flex min-h-[18px] flex-wrap items-center gap-1.5 px-1 text-xs text-em-text-secondary",
        group.outbound && "justify-end",
      )}>
        {group.sender === "ai" && (
          <span className="rounded-[5px] bg-em-violet-100 px-1.5 text-xs font-bold text-em-violet-700">AI</span>
        )}
        {group.sender !== "ai" && group.outbound && <span>{t("inbox.sender.you")}</span>}
        <span className="em-tabular">{formatDhakaClock(group.endAt, lang)}</span>
        {pending && <span>{t("inbox.deliveryStatus.pending")}</span>}
        {confirmed && (
          <span
            data-testid="inbox-delivery-tick"
            title={tickLabel}
            aria-label={tickLabel}
            role="img"
            tabIndex={0}
            className="inline-flex text-em-success-700"
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        )}
        {failedMsg && (
          retrySafe ? (
            <>
              <span className="font-semibold text-em-danger-700">{t("inbox.deliveryStatus.failed")}</span>
              <button
                type="button"
                onClick={() => void handleRetryMessage(failedMsg)}
                disabled={retryingMessageId === failedMsg.id}
                aria-busy={retryingMessageId === failedMsg.id}
                className={cn(
                  "inline-flex min-h-11 min-[900px]:min-h-7 items-center gap-1 rounded px-1.5 text-xs font-semibold text-em-violet-700 hover:bg-em-violet-50 disabled:cursor-not-allowed disabled:opacity-50",
                  FOCUS_RING,
                )}
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                {t("inbox.retry")}
              </button>
            </>
          ) : (
            <span className="font-semibold text-em-sunlight-700" data-testid="inbox-delivery-outcome-unknown">
              {t("inbox.deliveryStatus.unknown")}
            </span>
          )
        )}
      </div>
    );
  };

  const handleLoadOfferedDraft = () => {
    if (!activeDraftId) return;
    const convId = selectedConversation.id;
    const previousText = draftTextRef.current;
    const state = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
    const restoreAsLoaded = state.loadedDraftId === activeDraftId;
    updateDraftSafety(convId, {
      loadedDraftId: activeDraftId,
      loadedOriginalText: activeDraftText,
      pendingOfferDraftId: null,
      newMessageNotice: false,
      submittedText: null,
      undo: {
        text: previousText,
        restoreDraftId: restoreAsLoaded ? activeDraftId : null,
        restoreOriginalText: restoreAsLoaded ? activeDraftText : null,
      },
    });
    applyDraftTextForConversation(convId, activeDraftText);
  };

  const handleUndoAiDraft = () => {
    const convId = selectedConversation.id;
    const state = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
    const undo = state.undo;
    if (!undo) return;
    const restoreAsLoaded = Boolean(undo.restoreDraftId && undo.restoreDraftId === activeDraftId);
    updateDraftSafety(convId, {
      loadedDraftId: restoreAsLoaded ? undo.restoreDraftId : null,
      loadedOriginalText: restoreAsLoaded ? undo.restoreOriginalText : null,
      pendingOfferDraftId: activeDraftId && !restoreAsLoaded ? activeDraftId : null,
      undo: null,
      newMessageNotice: false,
      submittedText: null,
    });
    applyDraftTextForConversation(convId, undo.text);
  };

  const handleDismissAiDraft = () => {
    const convId = selectedConversation.id;
    const draftId = heldAiMsg?.id;
    if (!draftId) return;
    const state = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
    const currentText = draftTextByConvRef.current[convId] ?? draftTextRef.current;
    const loadedEdited = state.loadedDraftId === draftId
      && (state.loadedOriginalText === null || currentText.trim() !== state.loadedOriginalText.trim());
    void Promise.resolve(onDismissSuggestion(draftId)).then(() => {
      const latest = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
      if (latest.loadedDraftId === draftId) {
        if (loadedEdited) {
          // Rule 1/2: edited text is the merchant's text; keep it as a normal reply.
          updateDraftSafety(convId, {
            loadedDraftId: null,
            loadedOriginalText: null,
            pendingOfferDraftId: null,
            undo: null,
            newMessageNotice: false,
            submittedText: null,
          });
        } else {
          clearDraftSafety(convId);
          applyDraftTextForConversation(convId, "");
        }
      } else if (latest.pendingOfferDraftId === draftId) {
        updateDraftSafety(convId, { pendingOfferDraftId: null, undo: null, submittedText: null });
      }
    });
  };

  const handleNewAiDraft = () => {
    if (onRegenerateDraft && heldAiMsg) void onRegenerateDraft(heldAiMsg.id);
  };

  // Composer "AI draft" tool: follows the same rules as automatic loading.
  // It never overwrites text; text typed while generating is respected when
  // the fresh draft arrives through the messages effect.
  const aiDraftRequest = planFeaturesAdvancedAI && onRegenerateDraft
    ? async () => {
        if (activeDraftId) {
          const convId = selectedConversation.id;
          const state = draftSafetyRef.current[convId] ?? EMPTY_DRAFT_SAFETY;
          if (state.loadedDraftId === activeDraftId) return;
          if (draftTextRef.current.trim() === "") {
            updateDraftSafety(convId, {
              loadedDraftId: activeDraftId,
              loadedOriginalText: activeDraftText,
              pendingOfferDraftId: null,
              undo: null,
              newMessageNotice: false,
              submittedText: null,
            });
            applyDraftTextForConversation(convId, activeDraftText);
          } else if (state.pendingOfferDraftId !== activeDraftId) {
            updateDraftSafety(convId, {
              loadedDraftId: null,
              loadedOriginalText: null,
              pendingOfferDraftId: activeDraftId,
              undo: null,
              newMessageNotice: false,
              submittedText: null,
            });
          }
          return;
        }
        await onRegenerateDraft(null);
      }
    : undefined;

  const draftLoadedInBox = Boolean(
    activeDraftId && heldAiMsg && currentDraftSafety.loadedDraftId === activeDraftId,
  );
  const draftOffered = Boolean(
    activeDraftId && heldAiMsg && !draftLoadedInBox && currentDraftSafety.pendingOfferDraftId === activeDraftId,
  );

  return (
    <div
      ref={rootRef}
      className={cn(
        "inbox-thread-col min-w-0 flex-1 flex-col bg-em-bg-app",
        mobilePanelOpen ? "flex" : "hidden",
        "min-[900px]:flex",
      )}
    >
      {/* Thread header — 56px, never grows */}
      <div
        data-testid="inbox-thread-header"
        className="flex h-14 flex-none items-center gap-1 border-b border-em-border bg-em-bg-surface pl-1 pr-2 min-[900px]:gap-2 min-[900px]:pl-4 min-[900px]:pr-3"
      >
        <button
          type="button"
          className={cn(
            "inline-flex h-11 w-11 flex-none items-center justify-center rounded-lg text-em-text-secondary hover:text-em-text-primary min-[900px]:hidden",
            FOCUS_RING,
          )}
          onClick={onMobileBack}
          aria-label={t("inbox.backToConversations")}
        >
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>

        <CustomerAvatar
          key={selectedConversation.customer?.profile_pic || selectedConversation.id}
          name={displayName}
          profilePic={selectedConversation.customer?.profile_pic}
          size={compactHeader ? 32 : 34}
        />

        <div className="min-w-0 flex-1 leading-tight">
          <h2
            data-testid="inbox-thread-name"
            className="flex min-w-0 items-baseline gap-1 text-[14px] font-bold leading-[21px] text-em-text-primary min-[900px]:text-[15px]"
          >
            <span className="min-w-0 truncate">{rowName.primary}</span>
            {rowName.suffix && (
              <span className="flex-none whitespace-nowrap">· {rowName.suffix}</span>
            )}
          </h2>
          <div
            ref={metaRowRef}
            data-testid="inbox-thread-meta"
            className="relative flex h-5 min-w-0 items-center gap-1.5 text-xs text-em-text-secondary"
          >
            {headerBadge && (
              <span
                ref={badgeRef}
                data-testid="inbox-thread-status-badge"
                className={cn("inline-flex h-5 flex-none items-center rounded-full px-2 text-xs font-semibold", ROW_TONE_CLASS[headerBadge.tone])}
              >
                {headerBadge.label}
              </span>
            )}
            <span
              ref={pageMeasureRef}
              aria-hidden="true"
              className="pointer-events-none invisible absolute whitespace-nowrap text-xs"
            >
              {pageLabel}
            </span>
            {pageLabelFits && (
              <span data-testid="inbox-header-page-label" className="truncate">{pageLabel}</span>
            )}
          </div>
        </div>

        <div className="flex flex-none items-center gap-1.5">
          {isAiActive && !compactHeader && (
            <span
              role="status"
              aria-live="polite"
              title={t("inbox.aiTooltip")}
              className="inbox-hide-tight flex items-center gap-1.5 rounded-lg bg-em-violet-100 px-2.5 py-1.5 text-xs font-medium text-em-violet-700"
            >
              <Bot className="h-4 w-4" aria-hidden="true" />
              {t("inbox.aiActive")}
            </span>
          )}

          {selectedConversation.status !== "closed" && (
            <button
              type="button"
              onClick={() => onSetShowResolveDialog(true)}
              disabled={resolvingConversation}
              title={t("inbox.resolve")}
              aria-label={t("inbox.resolve")}
              className={cn(
                "inbox-thread-action inline-flex h-11 min-[900px]:h-9 items-center justify-center gap-1 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-2 text-[11px] font-semibold text-em-text-primary transition-colors hover:border-em-violet-600 hover:bg-em-violet-50 disabled:opacity-60 min-[900px]:gap-1.5 min-[900px]:px-2.5 min-[900px]:text-[13px]",
                FOCUS_RING,
              )}
            >
              {resolvingConversation ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              )}
              <span className="inbox-thread-action-label">{t("inbox.resolve")}</span>
            </button>
          )}

          {compactHeader ? (
            (planFeaturesAdvancedAI || onToggleContext) && (
              <details className="inbox-thread-more relative">
                <summary
                  className={cn(
                    "inline-flex h-11 w-11 cursor-pointer list-none items-center justify-center rounded-[10px] text-em-text-secondary hover:bg-em-violet-50 hover:text-em-violet-700 [&::-webkit-details-marker]:hidden",
                    FOCUS_RING,
                  )}
                  aria-label={t("inbox.moreActions")}
                  title={t("inbox.moreActions")}
                >
                  <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
                </summary>
                <div className="absolute right-0 top-12 z-30 min-w-[190px] rounded-xl border border-em-border bg-em-bg-surface p-1.5 shadow-[0_10px_30px_rgba(11,18,34,0.16)]">
                  {planFeaturesAdvancedAI && (
                    <button
                      type="button"
                      onClick={onToggleHITL}
                      disabled={togglingHITL}
                      className={cn(
                        "flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] font-medium text-em-text-primary hover:bg-em-violet-50",
                        FOCUS_RING,
                      )}
                    >
                      {selectedConversation.hitl
                        ? <UserCheck className="h-4 w-4" aria-hidden="true" />
                        : <User className="h-4 w-4" aria-hidden="true" />}
                      {selectedConversation.hitl ? t("inbox.resumeAi") : t("inbox.takeOver")}
                    </button>
                  )}
                  {onToggleContext && (
                    <button
                      type="button"
                      onClick={onToggleContext}
                      data-testid="context-toggle-more"
                      className={cn(
                        "flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] font-medium text-em-text-primary hover:bg-em-violet-50",
                        FOCUS_RING,
                      )}
                    >
                      <PanelRight className="h-4 w-4" aria-hidden="true" />
                      {t("inbox.context.title")}
                    </button>
                  )}
                </div>
              </details>
            )
          ) : (
            <>
              {planFeaturesAdvancedAI && (
                <button
                  type="button"
                  onClick={onToggleHITL}
                  disabled={togglingHITL}
                  title={selectedConversation.hitl ? t("inbox.resumeAiTooltip") : t("inbox.takeOverTooltip")}
                  className={cn(
                    "inbox-thread-action inline-flex h-11 min-[900px]:h-9 items-center justify-center gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-2.5 text-[13px] font-semibold text-em-text-primary transition-colors hover:border-em-violet-600 hover:bg-em-violet-50 disabled:opacity-60",
                    FOCUS_RING,
                  )}
                >
                  {togglingHITL
                    ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    : selectedConversation.hitl
                      ? <UserCheck className="h-4 w-4" aria-hidden="true" />
                      : <User className="h-4 w-4" aria-hidden="true" />}
                  <span className="inbox-thread-action-label">
                    {selectedConversation.hitl ? t("inbox.resumeAi") : t("inbox.takeOver")}
                  </span>
                </button>
              )}
              {onToggleContext && (
                <button
                  type="button"
                  data-testid="context-toggle"
                  onClick={onToggleContext}
                  aria-expanded={contextOpen === true}
                  aria-pressed={contextOpen === true}
                  aria-label={t("inbox.context.title")}
                  title={t("inbox.context.title")}
                  className={cn(
                    "inline-flex h-11 w-11 min-[900px]:h-9 min-[900px]:w-9 items-center justify-center rounded-[10px] text-em-text-secondary hover:bg-em-violet-50 hover:text-em-violet-700",
                    contextOpen && "bg-em-violet-100 text-em-violet-700",
                    FOCUS_RING,
                  )}
                >
                  <PanelRight className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* One status line, 36px max. Blocked first, then AI reply state, then takeover. */}
      {statusLine && (
        <div
          data-testid={statusLine.testid}
          role={statusLine.role}
          aria-live={statusLine.role ? undefined : "polite"}
          title={statusLine.text}
          className={cn(
            "flex h-9 flex-none items-center gap-2 border-b px-4 text-[13px]",
            statusLine.tone === "bad"
              ? "border-em-danger-700/20 bg-em-danger-100 text-em-danger-700"
              : "border-em-border bg-em-info-100 text-em-info-700",
          )}
        >
          {StatusIcon && <StatusIcon className="h-4 w-4 shrink-0" aria-hidden="true" />}
          <span className="min-w-0 truncate">{statusLine.text}</span>
        </div>
      )}

      {/* Messages — only this area scrolls; the composer is a sibling below. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={listRef}
          data-testid="inbox-messages"
          onScroll={handleListScroll}
          className={cn("min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-em-bg-app px-4 py-3.5", FOCUS_RING)}
          tabIndex={0}
          role="log"
          aria-label={t("inbox.evidence.conversation")}
          aria-live="polite"
        >
          {selectedConversation.is_history_import && (
            <div
              data-testid="inbox-history-partial-banner"
              className="mx-auto mb-3 flex w-max max-w-full items-center gap-2 rounded-full border border-em-border bg-em-violet-50 px-3 py-1 text-xs text-em-text-secondary"
            >
              <History className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("inbox.historyImport.partialLabel")}</span>
            </div>
          )}

          {loadingMessages ? (
            <div className="flex h-full flex-col justify-end gap-3" aria-busy="true">
              <span className="sr-only">{t("inbox.context.loading")}</span>
              <div className="h-10 w-[55%] animate-pulse rounded-[14px] rounded-bl-[5px] bg-em-bg-muted" aria-hidden="true" />
              <div className="ml-auto h-10 w-[45%] animate-pulse rounded-[14px] rounded-br-[5px] bg-em-violet-100" aria-hidden="true" />
              <div className="h-14 w-[62%] animate-pulse rounded-[14px] rounded-bl-[5px] bg-em-bg-muted" aria-hidden="true" />
            </div>
          ) : transcriptMessages.length === 0 ? (
            <div className="flex h-full items-center justify-center text-center text-sm text-em-text-secondary">
              <p>{t("inbox.noMessages")}</p>
            </div>
          ) : (
            <>
              {hasMoreMessages && (
                <div className="mb-2 flex justify-center">
                  <button
                    type="button"
                    onClick={onLoadOlderMessages}
                    disabled={loadingMoreMessages}
                    className={cn(
                      "flex min-h-11 items-center gap-1.5 rounded-full border border-em-border bg-em-bg-surface px-4 py-1.5 text-xs text-em-text-secondary hover:bg-em-bg-muted disabled:opacity-60",
                      FOCUS_RING,
                    )}
                  >
                    {loadingMoreMessages
                      ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                      : <ArrowUp className="h-3 w-3" aria-hidden="true" />}
                    {t("inbox.loadOlder")}
                  </button>
                </div>
              )}

              {transcriptGroups.map((item) => {
                if (item.kind === "day") {
                  return (
                    <span
                      key={`day-${item.key}`}
                      className="mx-auto my-2.5 block w-max rounded-full bg-em-bg-muted px-3 py-0.5 text-xs font-semibold text-em-text-secondary"
                    >
                      {formatDayLabel(item.at, lang, t)}
                    </span>
                  );
                }
                return (
                  <div
                    key={`group-${item.id}`}
                    data-testid="inbox-message-group"
                    data-sender={item.sender}
                    className={cn(
                      "mb-3 flex flex-col gap-[3px]",
                      item.outbound ? "items-end" : "items-start",
                    )}
                  >
                    {item.messages.map((message) => (
                      <MessageBubble key={message.id} message={message} />
                    ))}
                    {renderGroupMeta(item)}
                  </div>
                );
              })}

              <div ref={messagesEndRef} />
            </>
          )}
        </div>

        {showNewMessages && (
          <button
            type="button"
            onClick={scrollToLatest}
            className={cn(
              "absolute bottom-3 left-1/2 z-10 inline-flex h-9 -translate-x-1/2 items-center rounded-full bg-em-violet-600 px-3.5 text-xs font-semibold text-white shadow-[0_6px_18px_rgba(11,18,34,0.2)] hover:bg-em-violet-700",
              FOCUS_RING,
            )}
          >
            {t("inbox.newMessages")}
          </button>
        )}
      </div>

      {/* Active checkout summary — compact strip directly above the composer */}
      {activeCheckoutSession && (
        <div
          data-testid="inbox-active-checkout"
          className="flex flex-none flex-wrap items-center justify-between gap-2 border-t border-em-border bg-em-violet-50/70 px-4 py-2 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2">
            <ShoppingBag className="h-4 w-4 shrink-0 text-em-violet-700" aria-hidden="true" />
            <div className="min-w-0">
              <p className="truncate font-semibold text-em-text-primary">
                {activeCheckoutSession.status === "SUSPENDED"
                  ? t("inbox.checkout.suspended")
                  : activeCheckoutSession.awaiting_resume
                    ? t("inbox.checkout.pausedForQuestion")
                    : t("inbox.checkout.inProgress")}
                {Array.isArray(activeCheckoutSession.lines) && activeCheckoutSession.lines.length > 0 && (
                  <span className="ml-1.5 font-normal text-em-text-secondary">
                    · {activeCheckoutSession.lines.map((l) => `${l.name || ""}${l.variant_label ? ` (${l.variant_label})` : ""} ×${l.quantity}`).join(", ")}
                  </span>
                )}
              </p>
              <p className="em-tabular text-em-text-secondary">
                {t("inbox.actions.checkoutTotal", { total: activeCheckoutSession.grand_total })}
                {activeCheckoutSession.customer_phone ? ` · ${activeCheckoutSession.customer_phone}` : ""}
              </p>
            </div>
          </div>
          {activeCheckoutSession.convertible && (
            <EmButton
              variant="primary"
              data-testid="inbox-thread-convert-checkout"
              disabled={convertingCheckout}
              loading={convertingCheckout}
              onClick={() => void handleConvertActiveCheckout()}
              className="shrink-0"
            >
              {t("inbox.actions.next.convert_checkout")}
            </EmButton>
          )}
        </div>
      )}

      {/* Superseded AI draft warning (INB-04): blocks accidental stale approval.
          When an edited draft was kept after the new customer message, the
          draft-new-message notice below is the single, specific status. */}
      {planFeaturesAdvancedAI && isDraftSuperseded && !currentDraftSafety.newMessageNotice && (
        <div
          role="status"
          data-testid="superseded-draft-banner"
          className="mx-3 mt-2 flex flex-none flex-wrap items-center justify-between gap-2 rounded-xl border border-em-sunlight-600/30 bg-em-sunlight-100 px-3 py-2 text-xs text-em-sunlight-700"
        >
          <span className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t("inbox.draftSuperseded")}
          </span>
          {onRegenerateDraft && (
            <EmButton
              variant="secondary"
              data-testid="regenerate-superseded-draft"
              disabled={regeneratingDraft}
              loading={regeneratingDraft}
              onClick={() => void onRegenerateDraft(heldAiMsg?.id ?? null)}
              className="gap-1.5"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {t("inbox.regenerateDraft")}
            </EmButton>
          )}
        </div>
      )}

      {currentDraftSafety.newMessageNotice && (
        <div
          role="status"
          data-testid="draft-new-message-notice"
          className="mx-3 mt-2 flex flex-none items-start gap-1.5 rounded-xl border border-em-sunlight-600/30 bg-em-sunlight-100 px-3 py-2 text-xs text-em-sunlight-700"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden="true" />
          <span>{t("inbox.composer.aiDraftOffer.newMessage")}</span>
        </div>
      )}

      {/* Composer — keyed per conversation so attachments and pickers never leak. */}
      <InboxComposer
        key={selectedConversation.id}
        selectedConversation={selectedConversation}
        is24hExpired={is24hExpired}
        replyWindow={replyWindow}
        customerOptedOut={customerOptedOut}
        interactionChoicesEnabled={interactionChoicesEnabled}
        templates={templates}
        quickReplyTemplates={quickReplyTemplates}
        loadingTemplates={loadingTemplates}
        planFeaturesAdvancedAI={planFeaturesAdvancedAI}
        draft={effectiveDraftText}
        onDraftChange={handleComposerDraftChange}
        getPendingDraftKey={getPendingDraftKey}
        setPendingDraftKey={setPendingDraftKey}
        clearPendingDraftKey={clearPendingDraftKey}
        onRequestAiDraft={aiDraftRequest}
        regeneratingDraft={regeneratingDraft}
        aiDraftReview={draftLoadedInBox && heldAiMsg ? {
          messageId: heldAiMsg.id,
          originalText: aiSuggestion,
          lowConfidence: isLowConfidence,
          blockedMessage: aiDraftBlockedMessage,
          undoAvailable: Boolean(currentDraftSafety.undo),
          onUndo: handleUndoAiDraft,
        } : null}
        aiDraftOffer={draftOffered && heldAiMsg ? {
          lowConfidence: isLowConfidence,
          blockedMessage: aiDraftBlockedMessage,
          onLoad: handleLoadOfferedDraft,
        } : null}
        onApproveAiDraft={handleApproveAiDraft}
        onDismissAiDraft={handleDismissAiDraft}
        onNewAiDraft={onRegenerateDraft ? handleNewAiDraft : undefined}
        onMessageSent={onMessageSent}
        onSendFailed={(err, conversationId) => onSendFailed(err, conversationId ?? selectedConversation.id)}
        onTemplatesChanged={onTemplatesChanged}
      />

      {/* Resolve dialog */}
      {showResolveDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-em-midnight-950/60 p-4"
          onKeyDown={(e) => { if (e.key === "Escape") { onSetShowResolveDialog(false); onSetResolveNote(""); } }}
          onClick={(e) => { if (e.target === e.currentTarget) { onSetShowResolveDialog(false); onSetResolveNote(""); } }}
        >
          <div
            ref={resolveDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="inbox-resolve-title"
            className="w-full max-w-md space-y-4 rounded-xl bg-em-bg-surface p-6 shadow-xl"
          >
            <div className="flex items-center gap-3">
              <CheckCircle2 className="h-6 w-6 shrink-0 text-em-success-700" aria-hidden="true" />
              <h2 id="inbox-resolve-title" className="text-lg font-semibold text-em-text-primary">
                {t("inbox.resolveDialogTitle")}
              </h2>
            </div>
            <p className="text-sm text-em-text-secondary">{t("inbox.resolveDialogDescription")}</p>
            {aiReplyMode === "AUTO" && (
              <p className="text-sm text-em-text-secondary">{t("inbox.resolveDialogResumeDescription")}</p>
            )}
            <textarea
              value={resolveNote}
              onChange={(e) => onSetResolveNote(e.target.value)}
              placeholder={t("inbox.resolveNotePlaceholder")}
              rows={3}
              className={cn(
                "w-full rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary focus:outline-none",
                FOCUS_RING,
              )}
            />
            <div className="flex justify-end gap-3">
              <EmButton
                variant="secondary"
                onClick={() => { onSetShowResolveDialog(false); onSetResolveNote(""); }}
              >
                {t("common.cancel")}
              </EmButton>
              <EmButton
                variant="primary"
                onClick={onResolve}
                disabled={resolvingConversation}
                loading={resolvingConversation}
              >
                {t("inbox.resolveConfirm")}
              </EmButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
