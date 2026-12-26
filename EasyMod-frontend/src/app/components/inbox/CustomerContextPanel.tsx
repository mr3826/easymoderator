/**
 * CustomerContextPanel — context column (pinned beside the thread when there
 * is room, otherwise a drawer). Cards in brief order:
 * Customer · Current order · Quick actions · Assignment · Relationship and
 * history · Private notes · Evidence and sync (collapsed, last).
 *
 * Gated insights (relationship, RTO, opportunities) require the
 * customer_intelligence flag AND issue ZERO gated requests while it is off.
 * Read-only apart from the explicit CRM/ownership actions; every request is
 * tied to the verified customer id of the selected conversation.
 */
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Copy, ExternalLink, Phone, Plus, ShoppingBag, StickyNote, Tags, X,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/api";
import { getPilotStatus, getCustomer360 } from "@/api/domains/customer-intelligence";
import { getOrders } from "@/api/domains/order";
import { listCustomerNotes, listCustomerTags, createCustomerNote, deleteCustomerNote, listTagVocabulary, setCustomerTags } from "@/api/domains/customer-crm";
import { authService } from "@/app/lib/auth";
import type { Customer360Detail, CustomerState, Opportunity } from "@/api/types/customer-intelligence";
import type { CustomerNote, CustomerTag } from "@/api/types/crm";
import type { Conversation, MessageSourceReference } from "@/api/types/conversation";
import type { Order } from "@/api/types/order";
import { formatRelative, initialOf, stateStyles } from "../customers/customerDisplay";
import { Badge } from "@/app/components/ui/badge";
import { cn } from "../ui/utils";
import { copyTextToClipboard } from "../storefront/storefrontUtils";
import OpportunityCard from "../customers/OpportunityCard";
import {
  InboxEvidenceRail,
  type OutboundResult,
} from "./InboxEvidenceRail";
import type { InboxNarrative } from "./derive";
import {
  ROW_TONE_CLASS,
  conversationDisplayName,
  conversationPageLabel,
  formatInboxNumber,
  formatTaka,
  replyReasonLabel,
  shortId,
} from "./inboxUi";
import { StorefrontHandoffButton } from "./StorefrontHandoffButton";

const STATE_LABEL_KEYS: Record<CustomerState, string> = {
  NEW: "customer360.states.NEW",
  INTERESTED: "customer360.states.INTERESTED",
  BUYER: "customer360.states.BUYER",
  REPEAT_BUYER: "customer360.states.REPEAT_BUYER",
  AT_RISK: "customer360.states.AT_RISK",
  INACTIVE: "customer360.states.INACTIVE",
};

const RTO_LABEL_KEYS: Record<string, string> = {
  clear: "inbox.context.rto.clear",
  verify: "inbox.context.rto.verify",
  block: "inbox.context.rto.block",
};

const ORDER_TONES: Record<string, keyof typeof ROW_TONE_CLASS> = {
  draft: "plain",
  pending: "wait",
  confirmed: "wait",
  processing: "wait",
  completed: "resolved",
  delivered: "resolved",
  cancelled: "blocked",
  returned: "blocked",
};

/** "চলমান অর্ডার" is only truthful while an order is still in progress. */
const ACTIVE_ORDER_STATUSES = new Set(["draft", "pending", "confirmed", "processing"]);

const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

type Section<T> = { status: "idle" | "loading" | "ready" | "error"; data: T | null };

interface Props {
  conversation: Conversation;
  onClose?: () => void;
  /** Canonical PATCH result bubbled so the thread/list converge instantly. */
  onConversationChanged?: (updated: Conversation) => void;
  /** M05 INB-12: open inline assisted order drawer without leaving chat. */
  onOpenAssistedOrder?: () => void;
  /** Latest live customer inbound timestamp (keeps "last active" aligned with the 24h window). */
  lastCustomerActivityAt?: string | null;
  /** Evidence & sync card, collapsed and last. */
  evidence?: {
    narrative: InboxNarrative;
    sseConnected?: boolean;
    outboundResult?: OutboundResult;
    groundingRefs?: MessageSourceReference[] | null;
    lastActivityAt?: string | null;
  };
  /** P+01: authoritative opportunity changed from the context card. */
  onOpportunityChanged?: (opportunity: Opportunity) => void;
  /** True while the reply window is closed / customer opted out: the composer
   *  (and its Buy-link tool) is replaced, so Quick actions offers the link. */
  showBuyLinkAction?: boolean;
}

function Card({
  title,
  action,
  ariaLabel,
  testid,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  ariaLabel?: string;
  testid?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={ariaLabel ?? title}
      data-testid={testid}
      className="min-w-0 rounded-[14px] border border-em-border bg-em-bg-surface px-3.5 py-3"
    >
      <div className="mb-1.5 flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-bold text-em-text-primary">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function Kv({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-3 text-[13px]">
      <span className="flex-none text-em-text-secondary">{label}</span>
      <span className="flex min-w-0 items-center justify-end gap-1 text-right font-semibold text-em-text-primary [overflow-wrap:anywhere]">
        {children}
      </span>
    </div>
  );
}

function orderStatusLabel(t: (key: string, opts?: Record<string, unknown>) => string, status: string): string {
  return t(`orders.status.${status}`, { defaultValue: status });
}

function courierLabel(provider?: string | null): string {
  if (!provider) return "—";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function orderItemsLabel(order: Order): string {
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0) return "—";
  return items
    .map((item) => `${item.productName || "—"}${Number(item.quantity) > 1 ? ` × ${item.quantity}` : ""}`)
    .join(", ");
}

export default function CustomerContextPanel({
  conversation,
  onClose,
  onConversationChanged,
  onOpenAssistedOrder,
  lastCustomerActivityAt,
  evidence,
  onOpportunityChanged,
  showBuyLinkAction = false,
}: Props) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const customerId = conversation.customer_id ?? conversation.customer?.id ?? null;

  const [ciEnabled, setCiEnabled] = useState<boolean | null>(null);
  const [relationship, setRelationship] = useState<Section<Customer360Detail>>({ status: "idle", data: null });
  const [orders, setOrders] = useState<Section<Order[]>>({ status: "idle", data: null });
  const [notes, setNotes] = useState<Section<CustomerNote[]>>({ status: "idle", data: null });
  const [tags, setTags] = useState<Section<CustomerTag[]>>({ status: "idle", data: null });
  const [vocabulary, setVocabulary] = useState<CustomerTag[]>([]);

  // Notes + tags are re-pullable after a mutation. isStale is supplied by the
  // owning effect so a late response for a PREVIOUS conversation is dropped.
  const reloadNotes = (id: string, isStale: () => boolean) => {
    setNotes({ status: "loading", data: null });
    void listCustomerNotes(id, { limit: 3 })
      .then((page) => { if (!isStale()) setNotes({ status: "ready", data: page.data }); })
      .catch(() => { if (!isStale()) setNotes({ status: "error", data: null }); });
  };
  const reloadTags = (id: string, isStale: () => boolean) => {
    setTags({ status: "loading", data: null });
    void listCustomerTags(id)
      .then((page) => { if (!isStale()) setTags({ status: "ready", data: page.data }); })
      .catch(() => { if (!isStale()) setTags({ status: "error", data: null }); });
  };

  const requestIdRef = useRef(0);

  // Notes/tags mutation state (MW-V1 Phase 5/6).
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [tagEditOpen, setTagEditOpen] = useState(false);
  const [draftTagIds, setDraftTagIds] = useState<string[]>([]);
  const [crmBusy, setCrmBusy] = useState(false);
  const [crmError, setCrmError] = useState<string | null>(null);

  const authState = authService.getState();
  const myUserId = authState.user?.id ?? null;
  const privileged = ["owner", "admin"].includes(String(authState.currentShop?.role ?? "").toLowerCase());

  // captures the CURRENT request generation so a mutation re-pull that lands
  // after a conversation switch is discarded, exactly like the main effect.
  const currentStale = () => {
    const rid = requestIdRef.current;
    return () => rid !== requestIdRef.current;
  };

  const crmMessage = (e: unknown, fallback: string) =>
    (e as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || fallback;

  const submitNote = async () => {
    const body = noteDraft.trim();
    if (!body || !customerId) return;
    setCrmBusy(true); setCrmError(null);
    try {
      await createCustomerNote(customerId, body);
      setNoteDraft(""); setNoteOpen(false);
      reloadNotes(customerId, currentStale());
    } catch (e) {
      setCrmError(crmMessage(e, t("inbox.context.crmFailed")));
    } finally {
      setCrmBusy(false);
    }
  };

  const removeNote = async (noteId: string) => {
    if (!customerId) return;
    setCrmBusy(true); setCrmError(null);
    try {
      await deleteCustomerNote(customerId, noteId);
      reloadNotes(customerId, currentStale());
    } catch (e) {
      setCrmError(crmMessage(e, t("inbox.context.crmFailed")));
    } finally {
      setCrmBusy(false);
    }
  };

  const openTagEdit = async () => {
    if (tagEditOpen) { setTagEditOpen(false); return; }
    setDraftTagIds((tags.data ?? []).map((tag) => tag.id));
    setTagEditOpen(true);
    if (!vocabulary.length) {
      try { setVocabulary((await listTagVocabulary()).data ?? []); }
      catch { setVocabulary([]); }
    }
  };

  const applyTags = async () => {
    if (!customerId) return;
    setCrmBusy(true); setCrmError(null);
    try {
      await setCustomerTags(customerId, draftTagIds);
      setTagEditOpen(false);
      reloadTags(customerId, currentStale());
    } catch (e) {
      setCrmError(crmMessage(e, t("inbox.context.crmFailed")));
    } finally {
      setCrmBusy(false);
    }
  };

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    const controller = new AbortController();
    const stale = () => requestId !== requestIdRef.current;

    // No-cache discipline: switching conversations resets before loading.
    setRelationship({ status: "idle", data: null });
    setOrders({ status: "idle", data: null });
    setNotes({ status: "idle", data: null });
    setTags({ status: "idle", data: null });

    void (async () => {
      let enabled = ciEnabled;
      if (enabled === null) {
        try {
          const status = await getPilotStatus();
          enabled = status.customer_intelligence;
        } catch { enabled = false; }
        if (stale() || controller.signal.aborted) return;
        setCiEnabled(enabled);
      }
      if (!customerId) return; // honest: unlinked conversation

      // Operations (always authorized for the shop; id-scoped)
      setOrders({ status: "loading", data: null });
      void getOrders({ customer_id: customerId, limit: 3 })
        .then((rows) => { if (!stale() && !controller.signal.aborted) setOrders({ status: "ready", data: rows ?? [] }); })
        .catch(() => { if (!stale()) setOrders({ status: "error", data: null }); });

      // CRM reads (re-pullable after note/tag mutations)
      reloadNotes(customerId, stale);
      reloadTags(customerId, stale);
      setVocabulary([]);

      // Gated insights: NOT fetched while the platform flag is off.
      if (enabled) {
        setRelationship({ status: "loading", data: null });
        void getCustomer360(customerId)
          .then((detail) => { if (!stale() && !controller.signal.aborted) setRelationship({ status: "ready", data: detail }); })
          .catch(() => { if (!stale()) setRelationship({ status: "error", data: null }); });
      }
    })();

    return () => { controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId, conversation.id]);

  const copyValue = async (value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) toast.success(t("inbox.copied"));
    else toast.error(t("inbox.copyFailed"));
  };

  const name = conversationDisplayName(conversation, t);
  const phone = relationship.data?.customer?.phone || conversation.customer?.phone || null;
  const callHref = phone ? `tel:${String(phone).replace(/[^\d+]/g, "")}` : null;
  const pageLabel = conversationPageLabel(conversation);
  const lastActiveAt = lastCustomerActivityAt || conversation.last_inbound_at || conversation.updated_at;

  const orderRows = orders.data ?? [];
  const activeOrder = orderRows.find((o) => ACTIVE_ORDER_STATUSES.has(String(o.status))) ?? null;
  // Prefer an in-progress order; otherwise the latest order is shown honestly
  // as "সর্বশেষ অর্ডার" (never as a current/ongoing order).
  const currentOrder = activeOrder ?? orderRows[0] ?? null;
  const orderCardTitle = activeOrder || orderRows.length === 0
    ? t("inbox.context.currentOrder")
    : t("inbox.context.lastOrder");

  const openCreateOrder = () => {
    const params = new URLSearchParams({ create: "1" });
    if (customerId) params.set("customerId", customerId);
    if (conversation.id) params.set("conversationId", conversation.id);
    const channelId = conversation.metaChannel?.id ?? conversation.meta_channel_id;
    if (channelId) params.set("channelId", channelId);
    // WP-03: carry the conversation's authoritative channel so the order keeps
    // its true origin surface. channelId is the Meta Page row id, not a type.
    if (conversation.channel) params.set("channel", conversation.channel);
    navigate(`/orders?${params.toString()}`);
  };

  const opportunities = relationship.data?.opportunities ?? [];

  return (
    <aside
      data-testid="customer-context-panel"
      aria-label={t("inbox.context.title")}
      className="flex h-full min-h-0 w-full min-w-0 flex-col bg-em-bg-app"
    >
      <div className="flex h-14 flex-none items-center border-b border-em-border bg-em-bg-surface pl-4 pr-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-bold text-em-text-primary">
          {t("inbox.context.title")}
        </h2>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            data-testid="context-close"
            className={cn(
              "inline-flex h-11 w-11 items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-bg-muted",
              FOCUS,
            )}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 content-start gap-2 overflow-y-auto overflow-x-hidden p-2.5">
        {/* 1 · Customer */}
        <Card title={t("inbox.context.identity")}>
          <div className="mb-2 flex items-center gap-2.5">
            <span
              className="grid h-[42px] w-[42px] flex-none place-items-center rounded-full bg-em-violet-100 text-base font-bold text-em-violet-700"
              aria-hidden="true"
            >
              {initialOf(name)}
            </span>
            <div className="min-w-0">
              <b className="block truncate text-[15px] leading-[22px] text-em-text-primary">{name}</b>
              {customerId && (
                <a
                  href={`/customers?customerId=${encodeURIComponent(customerId)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    navigate(`/customers?customerId=${encodeURIComponent(customerId)}`);
                  }}
                  className={cn(
                    "inline-flex min-h-7 items-center gap-1 text-xs font-semibold text-em-violet-700 hover:underline",
                    FOCUS,
                  )}
                >
                  {t("inbox.context.viewProfile")}
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
            </div>
          </div>

          {!customerId && (
            <p className="mb-1 text-xs text-em-text-secondary" data-testid="context-no-link">
              {t("inbox.context.noLink")}
            </p>
          )}

          <Kv label={t("inbox.context.phone")}>
            {phone ? (
              <>
                <span className="em-tabular truncate text-em-text-primary" data-testid="context-customer-phone">
                  {phone}
                </span>
                {callHref && (
                  <a
                    href={callHref}
                    aria-label={t("inbox.call")}
                    title={t("inbox.call")}
                    className={cn(
                      "inline-flex h-8 w-8 flex-none items-center justify-center rounded-lg text-em-violet-700 hover:bg-em-violet-50",
                      FOCUS,
                    )}
                  >
                    <Phone className="h-4 w-4" aria-hidden="true" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => void copyValue(String(phone))}
                  aria-label={t("inbox.copy")}
                  title={t("inbox.copy")}
                  className={cn(
                    "inline-flex h-8 w-8 flex-none items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-violet-50 hover:text-em-violet-700",
                    FOCUS,
                  )}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                </button>
              </>
            ) : (
              <span className="text-em-text-secondary">—</span>
            )}
          </Kv>
          <Kv label={t("inbox.context.lastActive")}>
            <span className="em-tabular font-medium text-em-text-primary">
              {lastActiveAt ? formatRelative(lastActiveAt, i18n.language) : "—"}
            </span>
          </Kv>
          <Kv label={t("inbox.context.page")}>
            <span className="truncate">{pageLabel}</span>
          </Kv>

          {customerId && (
            <div className="mt-1 border-t border-em-border pt-2" aria-label={t("inbox.context.tags")}>
              {tags.status === "ready" && (tags.data?.length ?? 0) === 0 && !tagEditOpen && (
                <p className="text-xs text-em-text-secondary">{t("inbox.context.tagsEmpty")}</p>
              )}
              {tags.status === "ready" && (tags.data?.length ?? 0) > 0 && !tagEditOpen && (
                <div className="flex flex-wrap gap-1.5">
                  {tags.data!.map((tag) => (
                    <Badge key={tag.id} variant="secondary" className="text-xs">
                      <Tags className="mr-1 h-3 w-3" aria-hidden="true" />{tag.name}
                    </Badge>
                  ))}
                </div>
              )}
              {tagEditOpen && (
                <div className="space-y-1" data-testid="tag-editor">
                  {vocabulary.length === 0 && (
                    <p className="text-xs text-em-text-secondary">{t("inbox.context.tagsNoVocabulary")}</p>
                  )}
                  {vocabulary.map((tag) => {
                    const active = draftTagIds.includes(tag.id);
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        data-testid={`tag-choice-${tag.id}`}
                        aria-pressed={active}
                        onClick={() => setDraftTagIds((prev) => (active ? prev.filter((x) => x !== tag.id) : [...prev, tag.id]))}
                        className={cn(
                          "block min-h-11 w-full rounded-lg px-2 py-1.5 text-left text-xs",
                          active ? "bg-em-midnight-900 text-white" : "bg-em-bg-muted text-em-text-primary hover:bg-em-border/60",
                          FOCUS,
                        )}
                      >
                        {tag.name}
                        {typeof tag.usage_count === "number" ? ` · ${tag.usage_count}` : ""}
                      </button>
                    );
                  })}
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      data-testid="tag-apply"
                      disabled={crmBusy}
                      onClick={() => void applyTags()}
                      className={cn(
                        "min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-1.5 text-xs font-semibold text-em-text-primary hover:bg-em-bg-muted disabled:opacity-50",
                        FOCUS,
                      )}
                    >
                      {t("inbox.context.tagsApply")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setTagEditOpen(false)}
                      className="rounded-lg bg-em-bg-muted px-3 py-1.5 text-xs text-em-text-primary"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              )}
              {crmError && <p role="alert" className="mt-1 text-xs text-em-danger-700">{crmError}</p>}
            </div>
          )}
        </Card>

        {/* 2 · Current / latest order */}
        <Card title={orderCardTitle} testid="context-order-card">
          {!customerId ? (
            <p className="text-xs text-em-text-secondary">{t("inbox.context.noOrders")}</p>
          ) : orders.status === "loading" || orders.status === "idle" ? (
            <p className="text-xs text-em-text-secondary">{t("inbox.context.loading")}</p>
          ) : orders.status === "error" ? (
            <p className="text-xs text-em-text-secondary" data-testid="context-section-error">
              {t("inbox.context.unavailable")}
            </p>
          ) : currentOrder ? (
            <>
              <Kv label="ID">
                <span className="em-tabular truncate">{currentOrder.orderNumber || shortId(currentOrder.id)}</span>
              </Kv>
              <Kv label={t("inbox.context.items")}>
                <span className="font-medium">{orderItemsLabel(currentOrder)}</span>
              </Kv>
              <Kv label={t("inbox.context.total")}>
                <span className="em-tabular">{formatTaka(currentOrder.total, i18n.language)}</span>
              </Kv>
              <Kv label={t("inbox.context.status")}>
                <span
                  className={cn(
                    "inline-flex h-5 items-center rounded-full px-2 text-xs font-semibold",
                    ROW_TONE_CLASS[ORDER_TONES[currentOrder.status] ?? "plain"],
                  )}
                >
                  {orderStatusLabel(t, currentOrder.status)}
                </span>
              </Kv>
              <Kv label={t("inbox.context.courier")}>
                <span className="font-medium">{courierLabel(currentOrder.delivery_provider)}</span>
              </Kv>
              <button
                type="button"
                onClick={() => navigate(`/orders?orderId=${encodeURIComponent(currentOrder.id)}`)}
                className={cn(
                  "mt-1.5 inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-3 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 hover:bg-em-violet-50 min-[900px]:h-8",
                  FOCUS,
                )}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                {t("inbox.context.openOrder")}
              </button>
            </>
          ) : (
            <p className="text-xs text-em-text-secondary">{t("inbox.context.noOrders")}</p>
          )}
        </Card>

        {/* 3 · Quick actions */}
        <Card title={t("inbox.context.quickActions")}>
          <div className="grid grid-cols-2 gap-1.5">
            {onOpenAssistedOrder && (
              <button
                type="button"
                data-testid="inbox-assisted-order-open"
                onClick={onOpenAssistedOrder}
                className={cn(
                  "inline-flex h-11 min-[900px]:h-9 items-center justify-start gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-2.5 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 hover:bg-em-violet-50",
                  FOCUS,
                )}
              >
                <ShoppingBag className="h-3.5 w-3.5 flex-none text-em-violet-700" aria-hidden="true" />
                <span className="truncate">{t("inbox.assistedOrder.quickOrder")}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="context-create-order"
              onClick={openCreateOrder}
              className={cn(
                "inline-flex h-11 min-[900px]:h-9 items-center justify-start gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-2.5 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 hover:bg-em-violet-50",
                FOCUS,
              )}
            >
              <Plus className="h-3.5 w-3.5 flex-none text-em-violet-700" aria-hidden="true" />
              <span className="truncate">{t("inbox.context.createOrder")}</span>
            </button>
            {customerId && (
              <>
                <button
                  type="button"
                  data-testid="note-add-open"
                  onClick={() => setNoteOpen((o) => !o)}
                  aria-expanded={noteOpen}
                  className={cn(
                    "inline-flex h-11 min-[900px]:h-9 items-center justify-start gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-2.5 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 hover:bg-em-violet-50",
                    FOCUS,
                  )}
                >
                  <StickyNote className="h-3.5 w-3.5 flex-none text-em-violet-700" aria-hidden="true" />
                  <span className="truncate">{t("inbox.context.addNote")}</span>
                </button>
                <button
                  type="button"
                  data-testid="tag-edit-open"
                  onClick={() => void openTagEdit()}
                  aria-expanded={tagEditOpen}
                  className={cn(
                    "inline-flex h-11 min-[900px]:h-9 items-center justify-start gap-1.5 rounded-[10px] border border-em-border-strong bg-em-bg-surface px-2.5 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 hover:bg-em-violet-50",
                    FOCUS,
                  )}
                >
                  <Tags className="h-3.5 w-3.5 flex-none text-em-violet-700" aria-hidden="true" />
                  <span className="truncate">{t("inbox.context.addTag")}</span>
                </button>
              </>
            )}
          </div>
          {showBuyLinkAction && (
            <div className="mt-1.5">
              <StorefrontHandoffButton conversationId={conversation.id} />
            </div>
          )}
        </Card>

        {/* 4 · Assignment */}
        <OwnershipBlock conversation={conversation} onChanged={onConversationChanged} />

        {/* 5 · Relationship and history */}
        {customerId && (
          <Card title={t("inbox.context.relationship")}>
            {(ciEnabled === null || (ciEnabled === true && (relationship.status === "loading" || relationship.status === "idle"))) && (
              <p className="text-xs text-em-text-secondary" data-testid="context-section-loading">
                {t("inbox.context.loading")}
              </p>
            )}
            {ciEnabled === true && relationship.status === "error" && (
              <p className="text-xs text-em-text-secondary" data-testid="context-section-error">
                {t("inbox.context.unavailable")}
              </p>
            )}
            {ciEnabled === true && relationship.status === "ready" && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge className={`${stateStyles[relationship.data!.state]} text-xs`}>
                    {t(STATE_LABEL_KEYS[relationship.data!.state])}
                  </Badge>
                  {relationship.data!.rto_signal?.available && (
                    <Badge variant="outline" className="text-xs">
                      {t(RTO_LABEL_KEYS[String(relationship.data!.rto_signal.tier)] || "inbox.context.rto.clear")}
                    </Badge>
                  )}
                </div>
                <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-xs text-em-text-secondary">
                  <dt>{t("inbox.context.deliveredOrders")}</dt>
                  <dd className="em-tabular text-right text-em-text-primary">
                    {formatInboxNumber(Number(relationship.data!.summary.delivered_orders ?? relationship.data!.summary.total_orders ?? 0), i18n.language)}
                  </dd>
                  <dt>{t("inbox.context.deliveredValue")}</dt>
                  <dd className="em-tabular text-right text-em-text-primary">{formatTaka(relationship.data!.summary.delivered_value ?? 0, i18n.language)}</dd>
                  <dt>{t("inbox.context.returnedOrders")}</dt>
                  <dd className="em-tabular text-right text-em-text-primary" data-testid="context-returned-orders">
                    {formatInboxNumber(Number(relationship.data!.summary.returned_orders ?? 0), i18n.language)}
                  </dd>
                </dl>
                {relationship.data!.contactability && (
                  <p className="text-xs text-em-text-secondary" data-testid="context-contactability">
                    {relationship.data!.contactability.window_open
                      ? t("inbox.context.contactWindowOpen")
                      : t(`customer360.contactability.${relationship.data!.contactability.reason}`, {
                          defaultValue: relationship.data!.contactability.reason,
                        })}
                  </p>
                )}
                {Array.isArray(relationship.data!.orders) && relationship.data!.orders.some((o) => o.link === "PHONE_MATCH" || o.phone_match_ambiguous) && (
                  <p
                    role="status"
                    data-testid="context-phone-match-warning"
                    className="rounded-lg border border-em-sunlight-600/30 bg-em-sunlight-100 px-2.5 py-1.5 text-xs text-em-sunlight-700"
                  >
                    {relationship.data!.orders.some((o) => o.phone_match_ambiguous)
                      ? t("inbox.context.phoneMatchAmbiguous")
                      : t("inbox.context.phoneMatchUnverified")}
                  </p>
                )}
              </div>
            )}

            {/* Recent orders are an operations read (not gated by customer
                intelligence), so they show whether the flag is on or off. */}
            {orderRows.length > 0 && (
              <div className="mt-2 space-y-1 border-t border-em-border pt-2">
                <p className="text-xs font-semibold text-em-text-secondary">{t("inbox.context.operations")}</p>
                <ul className="space-y-1">
                  {orderRows.map((o) => {
                    const c360Order = relationship.data?.orders?.find((item) => item.id === o.id);
                    const isPhoneMatch = c360Order?.link === "PHONE_MATCH";
                    return (
                      <li key={o.id}>
                        <button
                          type="button"
                          onClick={() => navigate(`/orders?orderId=${encodeURIComponent(o.id)}`)}
                          className={cn(
                            "flex min-h-11 w-full items-center gap-2 rounded-lg px-1.5 text-left text-xs text-em-text-primary hover:bg-em-violet-50 min-[900px]:min-h-8",
                            FOCUS,
                          )}
                          data-testid="context-order-row"
                        >
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {o.orderNumber || shortId(o.id)}
                            <span className="font-normal text-em-text-secondary">
                              {" "}· {orderStatusLabel(t, o.status)}
                            </span>
                            {isPhoneMatch && (
                              <span className="ml-1 rounded bg-em-sunlight-100 px-1 py-0.5 text-[11px] text-em-sunlight-700">
                                {t("inbox.context.phoneMatchBadge")}
                              </span>
                            )}
                          </span>
                          <span className="em-tabular flex-none text-em-text-secondary">
                            {formatTaka(o.total, i18n.language)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {ciEnabled === false && orderRows.length === 0 && !conversation.open_opportunity && opportunities.length === 0 && (
              <p className="text-xs text-em-text-secondary" data-testid="context-section-empty">
                {t("inbox.context.relationshipEmpty")}
              </p>
            )}

            {/* Sales opportunities — the live opportunity comes from the
                conversation projection, so it is shown even while the gated
                360 relationship facts are off or loading. */}
            {(conversation.open_opportunity || opportunities.length > 0) && (
              <div className="mt-2 space-y-1.5 border-t border-em-border pt-2">
                <p className="text-xs font-semibold text-em-text-secondary">{t("inbox.context.opportunities")}</p>
                {conversation.open_opportunity && (
                  <div data-testid="inbox-lead-insight" className="min-w-0 [&>article]:p-3 [&>article]:shadow-none">
                    <OpportunityCard
                      opportunity={conversation.open_opportunity}
                      showCustomer={false}
                      onChanged={(updated) => onOpportunityChanged?.(updated)}
                    />
                  </div>
                )}
                {opportunities.length > 0 && (
                  <div className="space-y-1" data-testid="context-opportunity-history">
                    <p className="text-xs font-semibold text-em-text-secondary">
                      {t("inbox.context.opportunityHistory")}
                    </p>
                    <ul className="space-y-1">
                      {opportunities.slice(0, 3).map((opp) => {
                        const statusText = t(`customer360.opportunityStatus.${opp.status}`, { defaultValue: opp.status });
                        const reasonText = opp.resolution_reason
                          ? t(`customer360.resolutionReasons.${opp.resolution_reason}`, { defaultValue: opp.resolution_reason })
                          : "";
                        return (
                          <li key={opp.id} className="flex items-center justify-between gap-2 text-xs">
                            <span className="min-w-0 truncate text-em-text-primary">
                              {statusText}
                              {reasonText && reasonText !== statusText ? ` · ${reasonText}` : ""}
                            </span>
                            {opp.converted_order_id && (
                              <button
                                type="button"
                                onClick={() => navigate(`/orders?orderId=${encodeURIComponent(opp.converted_order_id!)}`)}
                                className="flex-none font-medium text-em-violet-700 hover:underline"
                              >
                                {t("inbox.context.openOrder")}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </Card>
        )}

        {/* 6 · Private notes */}
        {customerId && (
          <Card title={t("inbox.context.notes")}>
            {noteOpen && (
              <div className="mb-2">
                <textarea
                  data-testid="note-composer"
                  value={noteDraft}
                  maxLength={2000}
                  rows={3}
                  aria-label={t("inbox.context.notes")}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  className={cn(
                    "w-full rounded-lg border border-em-border-input bg-em-bg-surface p-2 text-xs text-em-text-primary focus:border-em-violet-600 focus:outline-none",
                    FOCUS,
                  )}
                />
                <button
                  type="button"
                  data-testid="note-save"
                  disabled={crmBusy || !noteDraft.trim()}
                  onClick={() => void submitNote()}
                  className={cn(
                    "mt-1 min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-1.5 text-xs font-semibold text-em-text-primary hover:bg-em-bg-muted disabled:opacity-50",
                    FOCUS,
                  )}
                >
                  {t("inbox.context.notesSave")}
                </button>
              </div>
            )}
            {notes.status === "loading" && <p className="text-xs text-em-text-secondary">{t("inbox.context.loading")}</p>}
            {notes.status === "error" && <p className="text-xs text-em-text-secondary">{t("inbox.context.unavailable")}</p>}
            {notes.status === "ready" && (notes.data?.length ?? 0) === 0 && (
              <p className="text-xs text-em-text-secondary">{t("inbox.context.notesEmpty")}</p>
            )}
            {notes.status === "ready" && (notes.data ?? []).length > 0 && (
              <ul className="space-y-1.5">
                {notes.data!.map((n) => (
                  <li key={n.id} className="rounded-lg border border-em-border bg-em-bg-muted p-2 text-xs text-em-text-primary">
                    <p className="whitespace-pre-line [overflow-wrap:anywhere]">{n.body}</p>
                    <p className="mt-1 flex items-center justify-between gap-2 text-xs text-em-text-secondary">
                      <span className="min-w-0 truncate">
                        <StickyNote className="mr-1 inline h-3 w-3" aria-hidden="true" />
                        {n.author_name} · {n.created_at ? formatRelative(n.created_at, i18n.language) : ""}
                      </span>
                      {(String(n.author_id) === String(myUserId) || privileged) && (
                        <button
                          type="button"
                          data-testid="note-delete"
                          aria-label={`${t("inbox.context.noteDelete")} ${n.author_name ?? ""}`}
                          disabled={crmBusy}
                          onClick={() => void removeNote(n.id)}
                          className="inline-flex min-h-11 flex-none items-center text-em-danger-700 hover:underline disabled:opacity-50"
                        >
                          {t("inbox.context.noteDelete")}
                        </button>
                      )}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}

        {/* 7 · Evidence and sync — collapsed and last */}
        {evidence?.narrative && (
          <InboxEvidenceRail
            conversation={conversation}
            narrative={evidence.narrative}
            sseConnected={evidence.sseConnected ?? true}
            outboundResult={evidence.outboundResult ?? "none"}
            groundingRefs={evidence.groundingRefs}
            lastActivityAt={evidence.lastActivityAt}
          />
        )}
      </div>
    </aside>
  );
}

interface AgentLike { id: string; full_name?: string; name?: string; role?: string | null }

/**
 * MW-V1 Phase 4: who owns this conversation, right now. Every action is the
 * canonical PATCH (claim == takeover; assignment verified shop-side). On 409
 * the SERVER reason is displayed verbatim and optimistic state is NOT applied;
 * privileged members additionally get the manager take-over (force) retry —
 * staff never see it, and the server enforces regardless.
 */
function OwnershipBlock({ conversation, onChanged }: {
  conversation: Conversation;
  onChanged?: (updated: Conversation) => void;
}) {
  const { t } = useTranslation();
  const state = authService.getState();
  const me = state.user?.id ?? null;
  const role = String(state.currentShop?.role ?? "").toLowerCase();
  const privileged = role === "owner" || role === "admin";

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicted, setConflicted] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [agents, setAgents] = useState<AgentLike[] | null>(null);

  const ownerName = conversation.assignee?.name || null;

  const mutate = async (patch: Record<string, unknown>, force = false) => {
    setBusy(true); setError(null); setConflicted(false);
    try {
      const updated = await apiClient.updateConversation(
        conversation.id, force ? { ...patch, force: true } : patch,
      );
      onChanged?.(updated);
      return true;
    } catch (err) {
      const e = err as { response?: { data?: { error?: { code?: string; message?: string } } }; message?: string };
      const code = e?.response?.data?.error?.code;
      // httpClient normalizes errors onto `.message`, dropping raw axios
      // `.response`; mirror the thread takeover handler so the authoritative
      // conflict reason surfaces, never a fabricated one.
      const message = e?.response?.data?.error?.message
        || (typeof e?.message === "string" && e.message && !/request failed|status code/i.test(e.message) ? e.message : "");
      if (code === "HUMAN_TAKEOVER_CONFLICT" || code === "HANDOFF_RESOLUTION_CONFLICT" || /assigned to another/i.test(message)) setConflicted(true);
      setError(message || t("inbox.context.owner.failed"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const openAssign = () => {
    setAssignOpen((o) => !o);
    if (!agents) {
      void apiClient.getShopAgents()
        .then((rows) => setAgents((rows ?? []) as unknown as AgentLike[]))
        .catch(() => setAgents([]));
    }
  };

  return (
    <Card title={t("inbox.context.assignment")}>
      <p className="text-xs text-em-text-primary" data-testid="context-owner">
        {conversation.assignee_id || ownerName
          ? t("inbox.assignedTo", { name: ownerName || t("inbox.context.owner.teammate") })
          : conversation.hitl
            ? t("inbox.context.owner.unclaimed")
            : t("inbox.context.owner.none")}
      </p>
      {conversation.needs_merchant_reply && conversation.needs_merchant_reply_reason && (
        <p className="mt-1 text-xs text-em-text-secondary" data-testid="inbox-handoff-reason">
          {replyReasonLabel(t, conversation.needs_merchant_reply_reason)}
        </p>
      )}

      <div className="mt-2 flex flex-wrap gap-1.5">
        {conversation.hitl && conversation.assignee_id !== me && (
          <button
            type="button"
            data-testid="context-claim"
            disabled={busy}
            onClick={() => void mutate({ hitl: true })}
            className={cn(
              "min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 py-1.5 text-xs font-semibold text-em-text-primary hover:bg-em-bg-muted disabled:opacity-50",
              FOCUS,
            )}
          >
            {t("inbox.context.owner.claim")}
          </button>
        )}
        <button
          type="button"
          data-testid="context-assign-open"
          disabled={busy}
          onClick={openAssign}
          aria-expanded={assignOpen}
          className={cn(
            "min-h-11 rounded-lg bg-em-bg-muted px-3 py-1.5 text-xs font-medium text-em-text-primary hover:bg-em-border/60 disabled:opacity-50",
            FOCUS,
          )}
        >
          {t("inbox.context.owner.assign")}
        </button>
        {conflicted && privileged && (
          <button
            type="button"
            data-testid="context-force"
            disabled={busy}
            onClick={() => void mutate({ hitl: true }, true)}
            className={cn(
              "min-h-11 rounded-lg bg-em-danger-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-em-danger-700/90 disabled:opacity-50",
              FOCUS,
            )}
          >
            {t("inbox.context.owner.force")}
          </button>
        )}
      </div>

      {assignOpen && (
        <ul className="mt-2 space-y-1" data-testid="context-assign-list">
          {(agents ?? []).map((a) => {
            const displayName = a.full_name || a.name || a.id;
            return (
              <li key={a.id}>
                <button
                  type="button"
                  disabled={busy || String(conversation.assignee_id) === String(a.id)}
                  onClick={() => void mutate({ assignee_id: a.id }).then((ok) => ok && setAssignOpen(false))}
                  className="w-full rounded-lg px-2 py-1.5 text-left text-xs text-em-text-primary hover:bg-em-bg-muted disabled:opacity-40"
                >
                  {displayName}{a.role ? ` · ${a.role}` : ""}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {error && (
        <p role="alert" className="mt-2 text-xs text-em-danger-700" data-testid="context-owner-error">{error}</p>
      )}
    </Card>
  );
}
