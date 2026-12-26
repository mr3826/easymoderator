/**
 * InboxComposer — pinned composer, sibling of the message list.
 * Window open: tool row (AI draft, quick replies, buy link, product card, file),
 * a 1–5 line textarea and the single filled violet Send button.
 * Window closed: the whole composer is replaced by one amber panel.
 */
import { useEffect, useRef, useState, ChangeEvent } from "react";
import {
  Send, Loader2, X, Paperclip, Zap, AlertTriangle, Search, Pencil,
  Trash2, Plus, Save, FileText, Image as ImageIcon, Package, Bot, Clock, Phone, RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import type { ResponseTemplate } from "@/api/types/conversation";
import type { Conversation, Message } from "@/api/types/conversation";
import type { Product, ProductVariant } from "@/api/types/product";
import { apiClient } from "@/api";
import { getProductVariants } from "@/api/domains/product";
import { getDenyMessage } from "@/lib/policy/deny-messages";
import { getErrorMessage } from "@shared/lib/http/errors";
import { EmButton } from "../dashboard/EmButton";
import { cn } from "../ui/utils";
import { StorefrontHandoffButton } from "./StorefrontHandoffButton";
import type { ReplyWindowState } from "./replyWindow";
import { formatInboxNumber } from "./inboxUi";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

const MAX_MESSAGE_HEIGHT = 132;

export interface AiDraftReview {
  messageId: string;
  originalText: string;
  lowConfidence?: boolean;
  /** Server copy explaining why this draft cannot be sent (policy/provider block). */
  blockedMessage?: string | null;
  undoAvailable?: boolean;
  onUndo?: () => void;
}

export interface AiDraftOffer {
  lowConfidence?: boolean;
  blockedMessage?: string | null;
  onLoad: () => void;
}

interface InboxComposerProps {
  selectedConversation: Conversation;
  is24hExpired: boolean;
  is24hWarning?: boolean;
  customerOptedOut?: boolean;
  interactionChoicesEnabled?: boolean;
  externalInsertText?: string | null;
  onExternalInsertConsumed?: () => void;
  templates: ResponseTemplate[];
  quickReplyTemplates: ResponseTemplate[];
  loadingTemplates: boolean;
  planFeaturesAdvancedAI?: boolean;
  /** Unsent text kept per conversation (controlled when provided). */
  draft?: string;
  onDraftChange?: (text: string, conversationId?: string) => void;
  /** Pending send Idempotency-Key store kept above this per-chat composer. */
  getPendingDraftKey?: (conversationId: string, fingerprint: string) => string | undefined;
  setPendingDraftKey?: (conversationId: string, fingerprint: string, key: string) => void;
  clearPendingDraftKey?: (conversationId: string, fingerprint?: string) => void;
  /** Composer "AI draft" tool: request a draft (inserted into the textarea, never sent). */
  onRequestAiDraft?: () => void | Promise<void>;
  regeneratingDraft?: boolean;
  /** Held AI draft loaded into the reply box (edited via the textarea, sent via approve API). */
  aiDraftReview?: AiDraftReview | null;
  /** A draft is ready but the box holds merchant text: offer to load it. */
  aiDraftOffer?: AiDraftOffer | null;
  onApproveAiDraft?: (editedText?: string) => Promise<void>;
  onDismissAiDraft?: () => void;
  onNewAiDraft?: () => void;
  /** Hours remaining in the 24h window (Meta channels, open window). */
  hoursLeft?: number;
  /** Single-source live 24h window from the customer's latest inbound message. */
  replyWindow?: ReplyWindowState;
  onMessageSent: (message: Message) => void;
  onSendFailed?: (error?: unknown, conversationId?: string) => void;
  onTemplatesChanged: () => Promise<void>;
}

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// D-A3-1: picker search is debounced and executed SERVER-side through the
// authorized catalog endpoint (GET /api/product with the `search` param).
const PRODUCT_SEARCH_DEBOUNCE_MS = 300;
const SUPPORTED_ATTACHMENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const emptyTemplateForm = { name: "", content: "", category: "Quick Reply" };

const fileToDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("Attachment read failed"));
    reader.readAsDataURL(file);
  });

const META_CHANNELS = ["facebook", "messenger"];

export function InboxComposer({
  selectedConversation,
  is24hExpired,
  customerOptedOut = false,
  interactionChoicesEnabled = false,
  externalInsertText = null,
  onExternalInsertConsumed,
  templates,
  quickReplyTemplates,
  loadingTemplates,
  planFeaturesAdvancedAI = false,
  draft,
  onDraftChange,
  getPendingDraftKey,
  setPendingDraftKey,
  clearPendingDraftKey,
  onRequestAiDraft,
  regeneratingDraft = false,
  aiDraftReview = null,
  aiDraftOffer = null,
  onApproveAiDraft,
  onDismissAiDraft,
  onNewAiDraft,
  hoursLeft,
  replyWindow,
  onMessageSent,
  onSendFailed,
  onTemplatesChanged,
}: InboxComposerProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language === "bn" ? "bn" : "en";
  const closedForPanel = replyWindow ? replyWindow.isExpired : is24hExpired;
  const outboundBlocked = closedForPanel || customerOptedOut;

  const [localDraft, setLocalDraft] = useState("");
  const editingMessage = draft !== undefined ? draft : localDraft;
  const editingMessageRef = useRef(editingMessage);
  editingMessageRef.current = editingMessage;
  const setEditingMessage = (
    value: string | ((current: string) => string),
    conversationIdOverride?: string,
  ) => {
    const current = editingMessageRef.current;
    const next = typeof value === "function" ? value(current) : value;
    editingMessageRef.current = next;
    const targetConversationId = conversationIdOverride ?? selectedConversation.id;
    if (draft !== undefined) onDraftChange?.(next, targetConversationId);
    else setLocalDraft(next);
  };

  const [isSending, setIsSending] = useState(false);
  const [sendPhase, setSendPhase] = useState<"idle" | "uploading" | "sending">("idle");
  const [sendError, setSendError] = useState<string | null>(null);
  const [selectedAttachment, setSelectedAttachment] = useState<File | null>(null);
  const selectedAttachmentRef = useRef(selectedAttachment);
  selectedAttachmentRef.current = selectedAttachment;
  const [showQuickReplies, setShowQuickReplies] = useState(false);
  const [quickSearch, setQuickSearch] = useState("");
  const [showTemplateManager, setShowTemplateManager] = useState(false);
  const [templateSearch, setTemplateSearch] = useState("");
  const [templateForm, setTemplateForm] = useState(emptyTemplateForm);
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [templateSaving, setTemplateSaving] = useState(false);
  const [deletingTemplateId, setDeletingTemplateId] = useState<string | null>(null);
  const [showProductPicker, setShowProductPicker] = useState(false);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [products, setProducts] = useState<Product[]>([]);
  const [productsError, setProductsError] = useState(false);
  const [productSearch, setProductSearch] = useState("");
  const [sendingProductId, setSendingProductId] = useState<string | null>(null);
  const [expandedProductId, setExpandedProductId] = useState<string | null>(null);
  const [variantsByProduct, setVariantsByProduct] = useState<Record<string, ProductVariant[]>>({});
  const [loadingVariantsId, setLoadingVariantsId] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const grow = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "42px";
    const next = Math.max(42, Math.min(MAX_MESSAGE_HEIGHT, el.scrollHeight + 2));
    el.style.height = `${next}px`;
  };
  useEffect(() => {
    grow();
  }, [editingMessage]);

  useEffect(() => {
    if (!externalInsertText) return;
    const current = draft !== undefined ? draft : localDraft;
    setEditingMessage(current.trim() ? `${current.trim()} ${externalInsertText}` : externalInsertText);
    onExternalInsertConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalInsertText]);

  const isMessengerThread =
    selectedConversation.channel === "messenger"
    || selectedConversation.channel === "facebook"
    || META_CHANNELS.includes(String(selectedConversation.metaChannel?.platform || "").toLowerCase());

  // Remaining reply time, never overstated:
  //  - under one hour: whole minutes rounded DOWN ("45m left"), or
  //    "Less than a minute left" when under 60 seconds;
  //  - otherwise: whole hours rounded DOWN ("22h left").
  // Driven by the single-source live window; `hoursLeft` remains a legacy
  // override used by isolated component tests.
  const remainingLabel: string | null = replyWindow
    ? replyWindow.isExpired
      ? null
      : replyWindow.remainingMs < 3_600_000
        ? replyWindow.minutesLeft >= 1
          ? t("inbox.composer.minutesLeft", { n: formatInboxNumber(replyWindow.minutesLeft, i18n.language) })
          : t("inbox.composer.lessThanMinute")
        : t("inbox.composer.hoursLeft", { n: formatInboxNumber(replyWindow.hoursLeft, i18n.language) })
    : isMessengerThread && !is24hExpired && typeof hoursLeft === "number" && hoursLeft > 0
      ? t("inbox.composer.hoursLeft", { n: formatInboxNumber(hoursLeft, i18n.language) })
      : null;
  const hoursSoon = replyWindow
    ? !replyWindow.isExpired && replyWindow.remainingMs < 3 * 3_600_000
    : typeof hoursLeft === "number" && hoursLeft <= 3;

  const productQueryGenRef = useRef(0);
  const productSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadProducts = async (search: string) => {
    const gen = ++productQueryGenRef.current;
    setLoadingProducts(true);
    setProductsError(false);
    try {
      const trimmed = search.trim();
      const params: Record<string, unknown> = { is_active: true };
      if (trimmed) params.search = trimmed;
      const list = await apiClient.getProducts(params);
      if (gen !== productQueryGenRef.current) return;
      setProducts(Array.isArray(list) ? list.filter((p) => p.is_active !== false) : []);
    } catch {
      if (gen !== productQueryGenRef.current) return;
      setProducts([]);
      setProductsError(true);
    } finally {
      if (gen === productQueryGenRef.current) setLoadingProducts(false);
    }
  };

  const handleToggleProductPicker = () => {
    if (closedForPanel) return;
    const next = !showProductPicker;
    setShowProductPicker(next);
    if (!next) return;
    if (productSearchTimerRef.current) {
      clearTimeout(productSearchTimerRef.current);
      productSearchTimerRef.current = null;
    }
    void loadProducts(productSearch);
  };

  const handleProductSearchChange = (value: string) => {
    setProductSearch(value);
    if (productSearchTimerRef.current) clearTimeout(productSearchTimerRef.current);
    productSearchTimerRef.current = setTimeout(() => {
      productSearchTimerRef.current = null;
      void loadProducts(value);
    }, PRODUCT_SEARCH_DEBOUNCE_MS);
  };

  useEffect(() => () => {
    if (productSearchTimerRef.current) clearTimeout(productSearchTimerRef.current);
    productQueryGenRef.current += 1;
  }, []);

  const handleToggleProductVariants = async (product: Product) => {
    if (expandedProductId === product.id) {
      setExpandedProductId(null);
      return;
    }
    setExpandedProductId(product.id);
    if (!variantsByProduct[product.id]) {
      setLoadingVariantsId(product.id);
      try {
        const res = await getProductVariants(product.id);
        setVariantsByProduct((prev) => ({
          ...prev,
          [product.id]: (res.variants || []).filter((v) => v.is_active !== false),
        }));
      } catch {
        setVariantsByProduct((prev) => ({ ...prev, [product.id]: [] }));
      } finally {
        setLoadingVariantsId(null);
      }
    }
  };

  const handleInsertProductText = (product: Product, variant?: ProductVariant | null) => {
    const unitPrice = variant && variant.price != null ? Number(variant.price) : Number(product.price);
    const variantLabel = variant
      ? [variant.option_name, variant.option_value].filter(Boolean).join(": ")
      : "";
    const parts = [
      product.name,
      variantLabel || null,
      Number.isFinite(unitPrice) ? `৳${unitPrice}` : null,
    ].filter(Boolean);
    const line = parts.join(" · ");
    setEditingMessage(editingMessage.trim() ? `${editingMessage.trim()}\n${line}` : line);
    setShowProductPicker(false);
  };

  const handleSendProductCard = async (product: Product, variant?: ProductVariant | null) => {
    if (outboundBlocked || sendingProductId) return;
    // Capture the originating chat: a late response must not touch whichever
    // chat is open when it resolves (handleMessageSent is keyed by it too).
    const sendConversationId = selectedConversation.id;
    const sendKey = variant ? `${product.id}:${variant.id}` : product.id;
    setSendingProductId(sendKey);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `card-${product.id}-${Date.now()}`;
      const payload = variant
        ? { product_id: product.id, variant_id: variant.id }
        : { product_id: product.id };
      const sent = await apiClient.sendProductCard(
        sendConversationId,
        payload,
        { idempotencyKey },
      );
      setShowProductPicker(false);
      setProductSearch("");
      setExpandedProductId(null);
      onMessageSent(sent.conversation_id ? sent : { ...sent, conversation_id: sendConversationId });
      toast.success(t("inbox.composer.productCardSent"));
    } catch (error) {
      toast.error(getErrorMessage(error, t("inbox.composer.productCardFailed")));
      onSendFailed?.(error, sendConversationId);
    } finally {
      setSendingProductId(null);
    }
  };

  const fileInputRef = useRef<HTMLInputElement>(null);
  const quickReplyRef = useRef<HTMLDivElement>(null);
  const isSendingRef = useRef(false);
  const attachmentIdentityRef = useRef(new WeakMap<File, string>());
  const retryIdempotencyKeysRef = useRef(new Map<string, string>());
  // Prefer the parent-owned per-conversation pending key store (survives this
  // composer remounting on chat switches); fall back to the local map when the
  // composer is rendered standalone.
  const getPendingKey = (conversationId: string, fingerprint: string) => (
    getPendingDraftKey
      ? getPendingDraftKey(conversationId, fingerprint)
      : retryIdempotencyKeysRef.current.get(fingerprint)
  );
  const rememberPendingKey = (conversationId: string, fingerprint: string, key: string) => {
    if (setPendingDraftKey) {
      setPendingDraftKey(conversationId, fingerprint, key);
      return;
    }
    retryIdempotencyKeysRef.current.set(fingerprint, key);
    if (retryIdempotencyKeysRef.current.size > 10) {
      const oldest = retryIdempotencyKeysRef.current.keys().next().value;
      if (oldest) retryIdempotencyKeysRef.current.delete(oldest);
    }
  };
  const forgetPendingKey = (conversationId: string, fingerprint: string) => {
    if (clearPendingDraftKey) {
      clearPendingDraftKey(conversationId, fingerprint);
      return;
    }
    retryIdempotencyKeysRef.current.delete(fingerprint);
  };

  const identityForAttachment = (file: File) => {
    let identity = attachmentIdentityRef.current.get(file);
    if (!identity) {
      identity = typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      attachmentIdentityRef.current.set(file, identity);
    }
    return identity;
  };

  const filteredQuickTemplates = quickReplyTemplates.filter((template) => {
    const query = quickSearch.trim().toLowerCase();
    if (!query) return true;
    return `${template.name} ${template.content} ${template.category || ""}`.toLowerCase().includes(query);
  });

  const filteredManagedTemplates = templates.filter((template) => {
    const query = templateSearch.trim().toLowerCase();
    if (!query) return true;
    return `${template.name} ${template.content} ${template.category || ""}`.toLowerCase().includes(query);
  });

  const handleAttachmentClear = () => {
    setSelectedAttachment(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleAttachmentPick = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] || null;
    if (!file) return;
    if (!SUPPORTED_ATTACHMENT_TYPES.has(file.type)) {
      toast.error(t("inbox.composer.unsupportedFileType"));
      event.target.value = "";
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      toast.error(t("inbox.composer.fileTooLarge"));
      event.target.value = "";
      return;
    }
    setSelectedAttachment(file);
  };

  const handleSendMessage = async () => {
    // Single-place send: the synchronous ref blocks a double click and
    // Enter+click before React re-renders the disabled button.
    if (isSendingRef.current) return;
    // Capture the originating chat at send start: async completion must clear
    // only this chat's reply box even if the merchant switched chats meanwhile.
    const sendConversationId = selectedConversation.id;
    const trimmed = editingMessage.trim();
    const blockedUnchanged = Boolean(aiDraftReview?.blockedMessage)
      && trimmed === (aiDraftReview?.originalText ?? "").trim();
    if (blockedUnchanged) {
      setSendError(aiDraftReview?.blockedMessage || t("inbox.errors.sendSuggestionFailed"));
      return;
    }
    // A loaded, non-blocked AI draft is approved/edited-and-sent through the
    // approve endpoint. Merchant-authored text (or a blocked draft the merchant
    // rewrote) goes through the normal reply path.
    if (aiDraftReview && !aiDraftReview.blockedMessage) {
      if (!trimmed) return;
      if (selectedAttachment) {
        const reason = t("inbox.errors.attachmentWithAiDraft");
        setSendError(reason);
        toast.error(reason);
        return;
      }
      if (customerOptedOut) {
        toast.error(t("inbox.errors.optedOutDisabled"));
        return;
      }
      if (is24hExpired) {
        toast.error(t("inbox.errors.outsideWindowDisabled"));
        return;
      }
      isSendingRef.current = true;
      const sentTextSnapshot = editingMessageRef.current;
      try {
        setIsSending(true);
        setSendError(null);
        setSendPhase("sending");
        // Unedited → approve endpoint; edited → edit-and-send on the same
        // approve endpoint. Either way the approval record is kept.
        const editedText = trimmed !== aiDraftReview.originalText.trim() ? trimmed : undefined;
        await onApproveAiDraft?.(editedText);
        // Rule 6: text typed while the approval was sending must survive.
        // Problem 2: clear only the chat that started this send.
        setEditingMessage((current) => (current === sentTextSnapshot ? "" : current), sendConversationId);
      } catch (err: unknown) {
        const fallback = t("inbox.errors.sendSuggestionFailed");
        setSendError(getErrorMessage(err, fallback) || fallback);
      } finally {
        isSendingRef.current = false;
        setIsSending(false);
        setSendPhase("idle");
      }
      return;
    }
    const hasAttachment = !!selectedAttachment;
    if (!selectedConversation || (!trimmed && !hasAttachment)) return;
    isSendingRef.current = true;
    if (customerOptedOut) {
      toast.error(t("inbox.errors.optedOutDisabled"));
      isSendingRef.current = false;
      return;
    }
    if (is24hExpired) {
      toast.error(t("inbox.errors.outsideWindowDisabled"));
      isSendingRef.current = false;
      return;
    }
    const sentTextSnapshot = editingMessageRef.current;
    const attachmentSnapshot = selectedAttachment;
    let draftFingerprint: string | null = null;
    try {
      setIsSending(true);
      setSendError(null);
      let messageType: "text" | "image" | "file" | "location" = "text";
      let metadata: Record<string, unknown> | undefined;
      let content = trimmed;

      if (selectedAttachment) {
        setSendPhase("uploading");
        const dataUrl = await fileToDataUrl(selectedAttachment);
        const isImage = selectedAttachment.type.startsWith("image/");
        messageType = isImage ? "image" : "file";
        metadata = {
          message_type: messageType,
          file_name: selectedAttachment.name,
          mime_type: selectedAttachment.type,
          file_size: selectedAttachment.size,
          file_data_url: dataUrl,
          delivery_status: "pending",
        };
        if (!content) content = selectedAttachment.name;
      }

      setSendPhase("sending");
      draftFingerprint = JSON.stringify([
        sendConversationId,
        content,
        messageType,
        selectedAttachment ? identityForAttachment(selectedAttachment) : null,
      ]);
      let idempotencyKey = getPendingKey(sendConversationId, draftFingerprint);
      if (!idempotencyKey) {
        idempotencyKey = typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        rememberPendingKey(sendConversationId, draftFingerprint, idempotencyKey);
      }
      const message = await apiClient.createMessage(sendConversationId, {
        content,
        sender: "agent",
        message_type: messageType,
        ...(metadata ? { metadata } : {}),
      }, { idempotencyKey });
      // Confirmed server result: the pending key for this text is no longer needed.
      forgetPendingKey(sendConversationId, draftFingerprint);
      onMessageSent(message.conversation_id ? message : { ...message, conversation_id: sendConversationId });
      const returnedState = message.delivery_state || message.metadata?.delivery_state;
      if (returnedState === "FAILED" || message.metadata?.delivery_status === "failed") {
        const providerAttempted = message.metadata?.provider_send_attempted === true
          && !message.provider_message_id
          && !message.metadata?.provider_message_id;
        const deliveryErr = typeof message.metadata?.delivery_error === "string" && message.metadata.delivery_error
          ? getDenyMessage(message.metadata.delivery_error, lang as "bn" | "en")
          : t(providerAttempted ? "inbox.deliveryStatus.unknown" : "inbox.taskOutcome.replyFailed");
        setSendError(deliveryErr);
      }
      // Rule 6: never clear text typed while this send was in flight; use the
      // snapshot so an untouched box clears while newer input stays. A new file
      // attached during the send is likewise kept; the sent one is cleared.
      setEditingMessage((current) => (current === sentTextSnapshot ? "" : current), sendConversationId);
      setSelectedAttachment((current) => (current === attachmentSnapshot ? null : current));
      if (selectedAttachmentRef.current === attachmentSnapshot && fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    } catch (err: unknown) {
      // A lost response (network/timeout, no HTTP response) keeps the pending
      // key above the composer so the same kept text reuses it after a switch.
      // A confirmed HTTP error response means no send is in doubt.
      if (draftFingerprint && (err as { response?: unknown })?.response) {
        forgetPendingKey(sendConversationId, draftFingerprint);
      }
      onSendFailed?.(err, sendConversationId);
      const rawMsg = getErrorMessage(err, "");
      const friendly = getDenyMessage(rawMsg || "error", lang as "bn" | "en");
      setSendError(friendly);
      toast.error(friendly);
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
      setSendPhase("idle");
    }
  };

  const resolveTemplateContent = (template: ResponseTemplate): string => {
    const customerName = selectedConversation?.customer?.name || "Customer";
    return template.content
      .replace(/\{\{\s*customer_name\s*\}\}/g, customerName)
      .replace(/\{\{\s*name\s*\}\}/g, customerName);
  };

  const handleTemplateInsert = (template: ResponseTemplate) => {
    const rendered = resolveTemplateContent(template).trim();
    if (!rendered) return;
    setEditingMessage(rendered);
    setShowQuickReplies(false);
  };

  const resetTemplateForm = () => {
    setTemplateForm(emptyTemplateForm);
    setEditingTemplateId(null);
  };

  const handleEditTemplate = (template: ResponseTemplate) => {
    setEditingTemplateId(template.id);
    setTemplateForm({
      name: template.name,
      content: template.content,
      category: template.category || "Quick Reply",
    });
  };

  const handleSaveTemplate = async () => {
    const name = templateForm.name.trim();
    const content = templateForm.content.trim();
    if (!name || !content) {
      toast.error(t("inbox.composer.templateRequiredFields"));
      return;
    }
    try {
      setTemplateSaving(true);
      if (editingTemplateId) {
        await apiClient.updateTemplate(editingTemplateId, {
          name,
          content,
          category: templateForm.category.trim() || "Quick Reply",
          is_active: true,
        });
      } else {
        await apiClient.createTemplate({
          name,
          content,
          category: templateForm.category.trim() || "Quick Reply",
          variables: [],
          is_active: true,
        });
      }
      await onTemplatesChanged();
      resetTemplateForm();
      toast.success(t("inbox.composer.templateSaved"));
    } catch (err: unknown) {
      toast.error((err as { message?: string })?.message || t("inbox.composer.templateSaveFailed"));
    } finally {
      setTemplateSaving(false);
    }
  };

  const handleDeleteTemplate = async (templateId: string) => {
    try {
      setDeletingTemplateId(templateId);
      await apiClient.deleteTemplate(templateId);
      await onTemplatesChanged();
      if (editingTemplateId === templateId) resetTemplateForm();
      toast.success(t("inbox.composer.templateDeleted"));
    } catch (err: unknown) {
      toast.error((err as { message?: string })?.message || t("inbox.composer.templateDeleteFailed"));
    } finally {
      setDeletingTemplateId(null);
    }
  };

  const sendLabel = sendPhase === "uploading"
    ? t("inbox.composer.uploading")
    : sendPhase === "sending"
      ? t("inbox.sending")
      : t("inbox.send");
  const blockedDraftUnchanged = Boolean(aiDraftReview?.blockedMessage)
    && editingMessage.trim() === (aiDraftReview?.originalText ?? "").trim();
  const sendDisabled = isSending
    || outboundBlocked
    || (aiDraftReview
      ? !editingMessage.trim() || blockedDraftUnchanged
      : !editingMessage.trim() && !selectedAttachment);
  const phone = selectedConversation.customer?.phone?.trim();
  const callHref = phone ? `tel:${phone.replace(/[^\d+]/g, "")}` : null;

  const toolButtonClass = cn(
    "inbox-tool-btn inline-flex h-11 min-[900px]:h-8 flex-none items-center gap-1.5 rounded-[10px] px-2.5 text-[13px] font-semibold text-em-text-secondary transition-colors hover:bg-em-violet-50 hover:text-em-violet-700 disabled:opacity-50",
    FOCUS_RING,
  );

  return (
    <div className="relative flex-none border-t border-em-border bg-em-bg-surface px-3 pb-3 pt-2">
      {selectedAttachment && (
        <div className="mb-2 inline-flex max-w-full items-center gap-2 rounded-lg border border-em-info-700/20 bg-em-info-100 px-3 py-1.5 text-sm text-em-info-700">
          {selectedAttachment.type.startsWith("image/")
            ? <ImageIcon className="h-4 w-4 flex-none" aria-hidden="true" />
            : <FileText className="h-4 w-4 flex-none" aria-hidden="true" />}
          <span className="max-w-56 truncate">{selectedAttachment.name}</span>
          <button
            type="button"
            onClick={handleAttachmentClear}
            className={cn("inline-flex min-h-11 min-w-11 items-center justify-center text-em-info-700 hover:text-em-midnight-900", FOCUS_RING)}
            aria-label={t("inbox.composer.removeAttachment")}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept="image/jpeg,image/png,image/gif,image/webp,application/pdf,text/plain,text/csv,.doc,.docx,.xls,.xlsx"
        onChange={handleAttachmentPick}
      />
      {sendError && (
        <div role="alert" className="mb-2 flex items-center gap-1 text-sm text-em-danger-700">
          <AlertTriangle className="h-4 w-4 flex-none" aria-hidden="true" />
          <span>{sendError}</span>
        </div>
      )}

      {customerOptedOut ? (
        <div
          data-testid="inbox-composer-closed"
          className="flex items-center gap-3 rounded-xl border border-em-sunlight-300 bg-em-sunlight-50 p-3 text-em-sunlight-700"
        >
          <AlertTriangle className="h-5 w-5 flex-none" aria-hidden="true" />
          <div className="min-w-0 flex-1 text-[13px] leading-5">
            <b className="block text-sm">{t("inbox.optedOutPlaceholder")}</b>
          </div>
          {callHref && phone && (
            <a
              href={callHref}
              className={cn("inline-flex h-11 flex-none items-center gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-3 text-[13px] font-semibold text-em-text-primary hover:border-em-violet-600", FOCUS_RING)}
            >
              <Phone className="h-4 w-4" aria-hidden="true" />
              {t("inbox.call")}
            </a>
          )}
        </div>
      ) : closedForPanel ? (
        <div
          data-testid="inbox-composer-closed"
          className="flex items-center gap-3 rounded-xl border border-em-sunlight-300 bg-em-sunlight-50 p-3 text-em-sunlight-700"
        >
          <Clock className="h-5 w-5 flex-none" aria-hidden="true" />
          <div className="min-w-0 flex-1 text-[13px] leading-5">
            <b className="block text-sm">{t("inbox.composer.windowClosed")}</b>
            <span>{t("inbox.composer.windowClosedBody")}</span>
          </div>
          {callHref && phone && (
            <a
              href={callHref}
              className={cn("inline-flex h-11 flex-none items-center gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-3 text-[13px] font-semibold text-em-text-primary hover:border-em-violet-600", FOCUS_RING)}
            >
              <Phone className="h-4 w-4" aria-hidden="true" />
              {t("inbox.call")}
            </a>
          )}
        </div>
      ) : (
        <>
          <div className="mb-1.5 flex items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {planFeaturesAdvancedAI && onRequestAiDraft && (
              <button
                type="button"
                data-testid="request-ai-draft-button"
                onClick={() => void onRequestAiDraft()}
                disabled={regeneratingDraft}
                title={t("inbox.composer.aiDraft")}
                aria-label={t("inbox.composer.aiDraft")}
                className={toolButtonClass}
              >
                {regeneratingDraft
                  ? <Loader2 className="h-4 w-4 flex-none animate-spin" aria-hidden="true" />
                  : <Bot className="h-4 w-4 flex-none" aria-hidden="true" />}
                <span className="inbox-tool-label">{t("inbox.composer.aiDraft")}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowQuickReplies((v) => !v)}
              title={t("inbox.composer.quickReplies")}
              aria-label={t("inbox.composer.quickReplies")}
              aria-expanded={showQuickReplies}
              className={toolButtonClass}
            >
              <Zap className="h-4 w-4 flex-none text-em-sunlight-600" aria-hidden="true" />
              <span className="inbox-tool-label">{t("inbox.composer.quickReplies")}</span>
            </button>

            <StorefrontHandoffButton
              conversationId={selectedConversation.id}
              variant="tool"
              label={t("inbox.composer.buyLink")}
              onInsertLink={(url) => setEditingMessage(editingMessage.trim() ? `${editingMessage.trim()} ${url}` : url)}
            />

            {interactionChoicesEnabled && isMessengerThread && (
              <div className="relative flex-none">
                <button
                  type="button"
                  data-testid="inbox-product-card-button"
                  onClick={handleToggleProductPicker}
                  disabled={is24hExpired}
                  title={
                    is24hExpired
                      ? t("inbox.composer.productCardWindowExpired")
                      : t("inbox.composer.sendProductCard")
                  }
                  aria-label={t("inbox.composer.sendProductCard")}
                  className={cn(toolButtonClass, "inbox-tool-optional")}
                >
                  <Package className="h-4 w-4 flex-none" aria-hidden="true" />
                  <span className="inbox-tool-label">{t("inbox.composer.productCard")}</span>
                </button>
                {showProductPicker && (
                  <div
                    data-testid="inbox-product-card-popover"
                    role="dialog"
                    aria-label={t("inbox.composer.productCardTitle")}
                    className="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-em-border bg-em-bg-surface shadow-lg"
                  >
                    <div className="flex items-center justify-between border-b border-em-border px-3 py-2.5">
                      <span className="text-xs font-semibold uppercase text-em-text-secondary">
                        {t("inbox.composer.productCardTitle")}
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowProductPicker(false)}
                        className={cn("inline-flex min-h-8 min-w-8 items-center justify-center text-em-text-secondary hover:text-em-text-primary", FOCUS_RING)}
                        aria-label={t("inbox.composer.closeProductPicker")}
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                    <div className="border-b border-em-border p-2">
                      <input
                        type="text"
                        value={productSearch}
                        onChange={(e) => handleProductSearchChange(e.target.value)}
                        placeholder={t("inbox.composer.productCardSearch")}
                        className={cn("min-h-10 w-full rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-1.5 text-sm text-em-text-primary focus:outline-none", FOCUS_RING)}
                      />
                    </div>
                    <div className="max-h-60 divide-y divide-em-border overflow-y-auto">
                      {loadingProducts && (
                        <div className="px-3 py-3 text-xs text-em-text-secondary">
                          {t("inbox.composer.productCardLoading")}
                        </div>
                      )}
                      {!loadingProducts && productsError && (
                        <div role="alert" className="px-3 py-3 text-xs text-em-danger-700">
                          <div className="flex items-start gap-1">
                            <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden="true" />
                            <span>{t("inbox.composer.productCardError")}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void loadProducts(productSearch)}
                            className={cn("mt-2 min-h-11 text-xs font-medium text-em-violet-700 hover:text-em-violet-900", FOCUS_RING)}
                          >
                            {t("inbox.composer.productCardRetry")}
                          </button>
                        </div>
                      )}
                      {!loadingProducts && !productsError && products.length === 0 && (
                        <div className="px-3 py-3 text-xs text-em-text-secondary">
                          {productSearch.trim()
                            ? t("inbox.composer.productCardNoResults")
                            : t("inbox.composer.productCardEmpty")}
                        </div>
                      )}
                      {!loadingProducts &&
                        !productsError &&
                        products.map((product) => {
                          const row = product as Product & { in_stock?: boolean };
                          const hasVariants = Array.isArray(product.product_variants) && product.product_variants.length > 0;
                          const isExpanded = expandedProductId === product.id;
                          const variants = variantsByProduct[product.id] ?? [];
                          const thumbUrl = product.image_url || (Array.isArray(product.images) ? product.images[0] : null);
                          return (
                            <div key={product.id} className="space-y-2 px-3 py-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-2">
                                  {thumbUrl && (
                                    <img
                                      src={thumbUrl}
                                      alt=""
                                      className="h-9 w-9 flex-none rounded-md border border-em-border object-cover"
                                    />
                                  )}
                                  <div className="min-w-0">
                                    <div className="truncate text-sm font-medium text-em-text-primary">
                                      {product.name}
                                    </div>
                                    {product.name_bn && (
                                      <div className="truncate text-xs text-em-text-secondary">{product.name_bn}</div>
                                    )}
                                    <div className="em-tabular text-xs text-em-text-secondary">
                                      ৳{Number(product.price)}
                                      {row.in_stock === false && (
                                        <span
                                          data-testid="product-card-out-of-stock"
                                          className="ml-2 font-medium text-em-danger-700"
                                        >
                                          {t("inbox.composer.productCardOutOfStock")}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </div>
                                <div className="flex flex-none items-center gap-1">
                                  {hasVariants && (
                                    <button
                                      type="button"
                                      data-testid={`product-card-variants-${product.id}`}
                                      onClick={() => void handleToggleProductVariants(product)}
                                      className={cn("min-h-9 rounded-lg border border-em-border-strong bg-em-bg-surface px-2 py-1 text-xs font-medium text-em-text-primary hover:bg-em-bg-muted", FOCUS_RING)}
                                    >
                                      {t("inbox.composer.selectVariant")}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleInsertProductText(product, null)}
                                    title={t("inbox.composer.insertProductDetails")}
                                    className={cn("min-h-9 rounded-lg border border-em-border-strong bg-em-bg-surface px-2 py-1 text-xs font-medium text-em-text-primary hover:bg-em-bg-muted", FOCUS_RING)}
                                  >
                                    {t("inbox.composer.insertShort")}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleSendProductCard(product)}
                                    disabled={sendingProductId === product.id}
                                    className={cn("min-h-9 rounded-lg bg-em-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-em-violet-700 disabled:opacity-50", FOCUS_RING)}
                                  >
                                    {sendingProductId === product.id ? "..." : t("inbox.composer.productCardSend")}
                                  </button>
                                </div>
                              </div>
                              {isExpanded && (
                                <div className="space-y-1 border-t border-em-border pt-2" data-testid={`product-variants-list-${product.id}`}>
                                  {loadingVariantsId === product.id ? (
                                    <p className="text-xs text-em-text-secondary">{t("inbox.context.loading")}</p>
                                  ) : variants.length === 0 ? (
                                    <p className="text-xs text-em-text-secondary">{t("inbox.composer.noActiveVariants")}</p>
                                  ) : variants.map((variant) => {
                                    const vPrice = variant.price != null ? Number(variant.price) : Number(product.price);
                                    const vLabel = [variant.option_name, variant.option_value].filter(Boolean).join(": ");
                                    const sendKey = `${product.id}:${variant.id}`;
                                    const vOut = product.track_quantity !== false && Number(variant.quantity ?? 0) <= 0;
                                    return (
                                      <div key={variant.id} className="flex items-center justify-between gap-2 rounded-md bg-em-bg-muted px-2 py-1.5 text-xs">
                                        <span className="min-w-0 truncate text-em-text-primary">
                                          {vLabel} · <span className="em-tabular">৳{vPrice}</span>
                                          {vOut && (
                                            <span className="ml-1.5 font-medium text-em-danger-700">
                                              {t("inbox.composer.productCardOutOfStock")}
                                            </span>
                                          )}
                                        </span>
                                        <div className="flex flex-none items-center gap-1">
                                          <button
                                            type="button"
                                            onClick={() => handleInsertProductText(product, variant)}
                                            className="min-h-8 rounded border border-em-border-strong bg-em-bg-surface px-2 py-0.5 text-xs font-medium text-em-text-primary"
                                          >
                                            {t("inbox.composer.insertShort")}
                                          </button>
                                          <button
                                            type="button"
                                            data-testid={`send-variant-card-${variant.id}`}
                                            onClick={() => void handleSendProductCard(product, variant)}
                                            disabled={sendingProductId === sendKey}
                                            className="min-h-8 rounded bg-em-violet-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-em-violet-700 disabled:opacity-50"
                                          >
                                            {sendingProductId === sendKey ? "..." : t("inbox.composer.productCardSend")}
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                    </div>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              data-testid="inbox-composer-file"
              onClick={() => fileInputRef.current?.click()}
              title={t("inbox.composer.attachFile")}
              aria-label={t("inbox.composer.attachFile")}
              className={cn(toolButtonClass, "inbox-tool-optional")}
            >
              <Paperclip className="h-4 w-4 flex-none" aria-hidden="true" />
              <span className="inbox-tool-label">{t("inbox.composer.file")}</span>
            </button>

            {remainingLabel && (
              <span
                data-testid="inbox-hours-left"
                className={cn(
                  "em-tabular ml-auto flex-none whitespace-nowrap pl-1 text-xs",
                  hoursSoon ? "font-semibold text-em-sunlight-700" : "text-em-text-secondary",
                )}
              >
                {remainingLabel}
              </span>
            )}
          </div>

          {showQuickReplies && (
            <div
              ref={quickReplyRef}
              className="absolute bottom-full left-3 z-30 mb-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-em-border bg-em-bg-surface shadow-xl"
            >
              <div className="flex items-center justify-between gap-2 border-b border-em-border bg-em-bg-muted px-3 py-2">
                <span className="text-xs font-semibold text-em-text-secondary">{t("inbox.composer.quickReplies")}</span>
                <button
                  type="button"
                  onClick={() => setShowTemplateManager(true)}
                  className={cn("min-h-11 text-xs font-medium text-em-violet-700 hover:text-em-violet-900", FOCUS_RING)}
                >
                  {t("inbox.composer.manageQuickReplies")}
                </button>
                <button
                  type="button"
                  onClick={() => setShowQuickReplies(false)}
                  className={cn("inline-flex min-h-11 min-w-11 items-center justify-center text-em-text-secondary hover:text-em-text-primary", FOCUS_RING)}
                  aria-label={t("inbox.composer.closeQuickReplies")}
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
              <div className="border-b border-em-border p-2">
                <div className="relative">
                  <Search className="absolute left-2 top-3.5 h-4 w-4 text-em-text-secondary" aria-hidden="true" />
                  <input
                    value={quickSearch}
                    onChange={(e) => setQuickSearch(e.target.value)}
                    placeholder={t("inbox.composer.searchQuickReplies")}
                    className={cn("min-h-11 w-full rounded-lg border border-em-border bg-em-bg-surface py-2 pl-8 pr-3 text-sm text-em-text-primary focus:outline-none", FOCUS_RING)}
                  />
                </div>
              </div>
              <div className="max-h-56 divide-y divide-em-border overflow-y-auto">
                {loadingTemplates && (
                  <div className="px-3 py-2 text-xs text-em-text-secondary">{t("inbox.composer.loadingQuickReplies")}</div>
                )}
                {filteredQuickTemplates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => handleTemplateInsert(template)}
                    className={cn("w-full px-3 py-2.5 text-left text-sm leading-snug text-em-text-primary transition-colors hover:bg-em-violet-50 hover:text-em-violet-700", FOCUS_RING)}
                  >
                    <div className="font-medium text-em-text-primary">{template.name}</div>
                    <div className="mt-1 line-clamp-2 text-xs text-em-text-secondary">{template.content}</div>
                  </button>
                ))}
                {!loadingTemplates && filteredQuickTemplates.length === 0 && (
                  <div className="px-3 py-3 text-xs text-em-text-secondary">{t("inbox.composer.noQuickRepliesHint")}</div>
                )}
              </div>
            </div>
          )}

          {aiDraftOffer && !aiDraftReview && (
            <>
              <div
                data-testid="ai-draft-offer"
                className="mb-1.5 flex min-w-0 flex-nowrap items-center gap-x-1.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1 text-[11px] font-semibold leading-4 text-em-violet-700 sm:text-xs">
                  <Bot className="hidden h-3.5 w-3.5 flex-none sm:block" aria-hidden="true" />
                  <span data-testid="ai-draft-offer-label" className="min-w-0 truncate">
                    {t("inbox.composer.aiDraftOffer.ready")}
                  </span>
                </div>
                <button
                  type="button"
                  data-testid="ai-draft-load"
                  onClick={() => aiDraftOffer.onLoad()}
                  disabled={isSending}
                  className={cn(
                    "inline-flex min-h-8 flex-none items-center whitespace-nowrap rounded-md px-1.5 text-[11px] font-semibold leading-4 text-em-violet-700 hover:bg-em-violet-50 disabled:opacity-50 sm:text-xs",
                    FOCUS_RING,
                  )}
                >
                  {t("inbox.composer.aiDraftOffer.showDraft")}
                </button>
              </div>
              {aiDraftOffer.lowConfidence && !aiDraftOffer.blockedMessage && (
                <p className="mb-1.5 flex items-center gap-1 text-xs text-em-sunlight-700">
                  <AlertTriangle className="h-3 w-3 flex-none" aria-hidden="true" />
                  {t("inbox.lowConfidence")}
                </p>
              )}
              {aiDraftOffer.blockedMessage && (
                <p
                  data-testid="ai-draft-offer-blocked"
                  className="mb-1.5 rounded-lg border border-em-danger-700/20 bg-em-danger-100 px-3 py-1.5 text-xs text-em-danger-700"
                >
                  {aiDraftOffer.blockedMessage}
                </p>
              )}
            </>
          )}

          {aiDraftReview && (
            <>
              <div
                data-testid="ai-draft-bar"
                className="mb-1.5 flex min-w-0 flex-nowrap items-center gap-x-1.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1 text-[11px] font-semibold leading-4 text-em-violet-700 sm:text-xs">
                  <Bot className="hidden h-3.5 w-3.5 flex-none sm:block" aria-hidden="true" />
                  <span data-testid="ai-draft-bar-label" className="min-w-0 truncate">
                    {t("inbox.composer.aiDraftBar.label")}
                  </span>
                </div>
                <div className="flex flex-none items-center gap-0.5 sm:gap-1">
                  {aiDraftReview.undoAvailable && aiDraftReview.onUndo && (
                    <button
                      type="button"
                      data-testid="ai-draft-undo"
                      onClick={() => aiDraftReview.onUndo?.()}
                      disabled={isSending}
                      className={cn(
                        "inline-flex min-h-8 items-center whitespace-nowrap rounded-md px-1 text-[11px] font-semibold leading-4 text-em-violet-700 hover:bg-em-violet-50 disabled:opacity-50 sm:px-1.5 sm:text-xs",
                        FOCUS_RING,
                      )}
                    >
                      {t("inbox.composer.aiDraftBar.undo")}
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="ai-draft-dismiss"
                    onClick={() => onDismissAiDraft?.()}
                    disabled={isSending}
                    className={cn(
                      "inline-flex min-h-8 items-center whitespace-nowrap rounded-md px-1 text-[11px] font-semibold leading-4 text-em-text-secondary hover:bg-em-bg-muted hover:text-em-text-primary disabled:opacity-50 sm:px-1.5 sm:text-xs",
                      FOCUS_RING,
                    )}
                  >
                    {t("inbox.ignore")}
                  </button>
                  {onNewAiDraft && (
                    <button
                      type="button"
                      data-testid="regenerate-draft-button"
                      onClick={() => onNewAiDraft()}
                      disabled={isSending || regeneratingDraft}
                      className={cn(
                        "inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-md px-1 text-[11px] font-semibold leading-4 text-em-violet-700 hover:bg-em-violet-50 disabled:opacity-50 sm:px-1.5 sm:text-xs",
                        FOCUS_RING,
                      )}
                    >
                      <RefreshCw className={cn("hidden h-3 w-3 flex-none sm:block", regeneratingDraft && "animate-spin")} aria-hidden="true" />
                      {t("inbox.composer.aiDraftBar.newDraft")}
                    </button>
                  )}
                </div>
              </div>
              {aiDraftReview.lowConfidence && !aiDraftReview.blockedMessage && (
                <p className="mb-1.5 flex items-center gap-1 text-xs text-em-sunlight-700">
                  <AlertTriangle className="h-3 w-3 flex-none" aria-hidden="true" />
                  {t("inbox.lowConfidence")}
                </p>
              )}
              {aiDraftReview.blockedMessage && (
                <p
                  data-testid="ai-draft-blocked"
                  className="mb-1.5 rounded-lg border border-em-danger-700/20 bg-em-danger-100 px-3 py-1.5 text-xs text-em-danger-700"
                >
                  {aiDraftReview.blockedMessage}
                </p>
              )}
              {!aiDraftReview.blockedMessage && selectedAttachment && (
                <p
                  data-testid="ai-draft-attachment-blocked"
                  className="mb-1.5 rounded-lg border border-em-danger-700/20 bg-em-danger-100 px-3 py-1.5 text-xs text-em-danger-700"
                >
                  {t("inbox.errors.attachmentWithAiDraft")}
                </p>
              )}
            </>
          )}

          <div className="flex items-end gap-2">
            <textarea
              ref={textareaRef}
              data-testid="message-input"
              rows={1}
              value={editingMessage}
              onChange={(e) => setEditingMessage(e.target.value)}
              placeholder={t("inbox.messagePlaceholder")}
              aria-label={t("inbox.messagePlaceholder")}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  // Never send while an IME (e.g. Bangla Avro) is still composing.
                  if (e.nativeEvent?.isComposing || (e.nativeEvent as KeyboardEvent | undefined)?.keyCode === 229) return;
                  e.preventDefault();
                  void handleSendMessage();
                }
              }}
              className={cn(
                "max-h-[132px] min-h-[42px] min-w-0 flex-1 resize-none rounded-[11px] border border-em-border-input bg-em-bg-surface px-3 py-2 text-[14.5px] leading-[1.6] text-em-text-primary placeholder:text-em-text-secondary focus:border-em-violet-600 focus:outline-none",
                FOCUS_RING,
              )}
            />
            <button
              type="button"
              data-testid="inbox-send"
              onClick={() => void handleSendMessage()}
              disabled={sendDisabled}
              aria-label={isSending ? sendLabel : t("inbox.send")}
              className={cn(
                "inline-flex h-[42px] flex-none items-center justify-center gap-1.5 rounded-[10px] px-3.5 text-[13px] font-semibold transition-colors",
                sendDisabled
                  ? "cursor-not-allowed bg-em-bg-muted text-em-text-secondary"
                  : "bg-em-violet-600 text-white hover:bg-em-violet-700",
                FOCUS_RING,
              )}
            >
              {isSending
                ? <Loader2 className="h-4 w-4 flex-none animate-spin" aria-hidden="true" />
                : <Send className="h-4 w-4 flex-none" aria-hidden="true" />}
              <span>{sendLabel}</span>
            </button>
          </div>
        </>
      )}

      {showTemplateManager && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-em-midnight-950/50"
          onClick={(event) => {
            if (event.target === event.currentTarget) setShowTemplateManager(false);
          }}
        >
          <div className="flex h-full w-full max-w-lg flex-col bg-em-bg-surface shadow-2xl">
            <div className="flex items-center justify-between border-b border-em-border px-5 py-4">
              <h2 className="text-base font-semibold text-em-text-primary">{t("inbox.composer.manageQuickReplies")}</h2>
              <button
                type="button"
                onClick={() => setShowTemplateManager(false)}
                className={cn("inline-flex min-h-11 min-w-11 items-center justify-center text-em-text-secondary hover:text-em-text-primary", FOCUS_RING)}
                aria-label={t("inbox.composer.closeQuickReplyManager")}
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <div className="space-y-3 border-b border-em-border p-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <input
                  value={templateForm.name}
                  onChange={(e) => setTemplateForm((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder={t("inbox.composer.quickReplyName")}
                  className={cn("min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary focus:outline-none", FOCUS_RING)}
                />
                <input
                  value={templateForm.category}
                  onChange={(e) => setTemplateForm((prev) => ({ ...prev, category: e.target.value }))}
                  placeholder={t("inbox.composer.categoryPlaceholder")}
                  className={cn("min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary focus:outline-none", FOCUS_RING)}
                />
              </div>
              <textarea
                value={templateForm.content}
                onChange={(e) => setTemplateForm((prev) => ({ ...prev, content: e.target.value }))}
                placeholder={t("inbox.composer.quickReplyMessage")}
                rows={4}
                className={cn("w-full rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-2 text-sm text-em-text-primary focus:outline-none", FOCUS_RING)}
              />
              <div className="flex flex-wrap items-center gap-2">
                <EmButton
                  variant="primary"
                  onClick={handleSaveTemplate}
                  disabled={templateSaving}
                  loading={templateSaving}
                  className="gap-2"
                >
                  {!templateSaving && (editingTemplateId ? <Save className="h-4 w-4" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />)}
                  {editingTemplateId ? t("common.save") : t("inbox.composer.createTemplate")}
                </EmButton>
                {editingTemplateId && (
                  <EmButton variant="secondary" onClick={resetTemplateForm}>
                    {t("common.cancel")}
                  </EmButton>
                )}
              </div>
            </div>
            <div className="border-b border-em-border p-5">
              <div className="relative">
                <Search className="absolute left-3 top-3.5 h-4 w-4 text-em-text-secondary" aria-hidden="true" />
                <input
                  value={templateSearch}
                  onChange={(e) => setTemplateSearch(e.target.value)}
                  placeholder={t("inbox.composer.searchQuickReplies")}
                  className={cn("min-h-11 w-full rounded-lg border border-em-border-strong bg-em-bg-surface py-2 pl-9 pr-3 text-sm text-em-text-primary focus:outline-none", FOCUS_RING)}
                />
              </div>
            </div>
            <div className="flex-1 divide-y divide-em-border overflow-y-auto">
              {filteredManagedTemplates.map((template) => (
                <div key={template.id} className="flex items-start gap-3 p-4">
                  <button
                    type="button"
                    onClick={() => handleTemplateInsert(template)}
                    className={cn("min-w-0 flex-1 text-left", FOCUS_RING)}
                  >
                    <div className="truncate text-sm font-semibold text-em-text-primary">{template.name}</div>
                    <div className="mt-0.5 text-xs text-em-text-secondary">{template.category || t("inbox.composer.defaultCategory")}</div>
                    <div className="mt-2 line-clamp-3 text-sm text-em-text-primary">{template.content}</div>
                  </button>
                  <div className="flex flex-none items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleEditTemplate(template)}
                      className={cn("inline-flex h-11 w-11 items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-violet-50 hover:text-em-violet-700", FOCUS_RING)}
                      aria-label={t("inbox.composer.editTemplateAria", { name: template.name })}
                    >
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteTemplate(template.id)}
                      disabled={deletingTemplateId === template.id}
                      className={cn("inline-flex h-11 w-11 items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-danger-100 hover:text-em-danger-700 disabled:opacity-50", FOCUS_RING)}
                      aria-label={t("inbox.composer.deleteTemplateAria", { name: template.name })}
                    >
                      {deletingTemplateId === template.id
                        ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        : <Trash2 className="h-4 w-4" aria-hidden="true" />}
                    </button>
                  </div>
                </div>
              ))}
              {!loadingTemplates && filteredManagedTemplates.length === 0 && (
                <div className="p-5 text-sm text-em-text-secondary">{t("inbox.composer.noSavedQuickReplies")}</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default InboxComposer;
