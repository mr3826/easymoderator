/**
 * Evidence & sync card — collapsed and last in the context column.
 * Presentational only: a native <details>/<dl>, never a combobox, never a
 * heading carrying the customer name, never an echo of message content.
 * Long identifiers are shortened with a copy button (full value in title).
 */
import { Copy, FileSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { Conversation, MessageSourceReference } from "@/api/types/conversation";
import { formatRelative } from "../customers/customerDisplay";
import { replyReasonLabel } from "./inboxUi";
import { shortId } from "./inboxUi";
import type { InboxNarrative } from "./derive";
import { copyTextToClipboard } from "../storefront/storefrontUtils";

export type OutboundResult = "confirmed" | "pending" | "failed" | "none";

const OUTCOME_KEYS: Record<OutboundResult, string> = {
  confirmed: "inbox.evidence.deliveryConfirmed",
  pending: "inbox.evidence.deliveryPending",
  failed: "inbox.evidence.deliveryFailed",
  none: "inbox.evidence.deliveryNone",
};

interface InboxEvidenceRailProps {
  conversation: Conversation;
  narrative: InboxNarrative;
  sseConnected: boolean;
  outboundResult: OutboundResult;
  groundingRefs?: MessageSourceReference[] | null;
  /** Customer's latest inbound time (same single source as the 24h window). */
  lastActivityAt?: string | null;
}

function Row({
  label,
  value,
  rawValue,
  tabular,
}: {
  label: string;
  value: string;
  rawValue?: string;
  tabular?: boolean;
}) {
  const { t } = useTranslation();
  const copy = async () => {
    const ok = await copyTextToClipboard(rawValue ?? value);
    if (ok) toast.success(t("inbox.copied"));
    else toast.error(t("inbox.copyFailed"));
  };
  return (
    <div className="flex items-baseline gap-2 text-[13px]">
      <dt className="flex-none text-em-text-secondary">{label}</dt>
      <dd
        className={`flex min-w-0 flex-1 items-center justify-end gap-1 text-right font-medium text-em-text-primary ${tabular ? "em-tabular" : ""}`}
        title={rawValue ?? value}
      >
        <span className="min-w-0 truncate">{value}</span>
        {rawValue !== undefined && (
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={t("inbox.copy")}
            title={t("inbox.copy")}
            className="inline-flex h-8 w-8 flex-none items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-violet-50 hover:text-em-violet-700"
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </dd>
    </div>
  );
}

export function InboxEvidenceRail({
  conversation,
  narrative,
  sseConnected,
  outboundResult,
  groundingRefs,
  lastActivityAt,
}: InboxEvidenceRailProps) {
  const { t, i18n } = useTranslation();
  const source = [
    conversation.channel,
    conversation.metaChannel?.displayName,
    conversation.metaChannel?.purposeLabel,
  ].filter(Boolean).join(" · ");
  const grounding = Array.isArray(groundingRefs) ? groundingRefs : [];
  const customerValue = conversation.customer_id
    ? `${conversation.customer?.name || t("inbox.unknownCustomer")} (${shortId(conversation.customer_id)})`
    : t("inbox.evidence.customerUnlinked");

  return (
    <details
      data-testid="inbox-evidence-rail"
      className="min-w-0 rounded-[14px] border border-em-border bg-em-bg-surface"
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-[14px] px-3.5 text-[13px] font-bold text-em-text-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none">
        <FileSearch className="h-4 w-4 flex-none text-em-text-secondary" aria-hidden="true" />
        {t("inbox.evidence.title")}
      </summary>
      <dl className="space-y-1 px-3.5 pb-3">
        <Row
          label={t("inbox.evidence.conversation")}
          value={shortId(conversation.id)}
          rawValue={conversation.id}
          tabular
        />
        <Row
          label={t("inbox.evidence.customer")}
          value={customerValue}
          rawValue={conversation.customer_id ? conversation.customer_id : undefined}
        />
        <Row label={t("inbox.evidence.source")} value={source} />
        <Row
          label={t("inbox.evidence.replyTask")}
          value={
            conversation.needs_merchant_reply
              ? t("inbox.evidence.replyTaskSentence", {
                  reason: replyReasonLabel(t, conversation.needs_merchant_reply_reason),
                })
              : t("inbox.replyReason.noReplyNeeded")
          }
        />
        <Row
          label={t("inbox.evidence.lastActivity")}
          value={lastActivityAt !== undefined
            ? formatRelative(lastActivityAt, i18n.language)
            : formatRelative(conversation.last_inbound_at ?? conversation.updated_at, i18n.language)}
          tabular
        />
        <Row label={t("inbox.evidence.delivery")} value={t(OUTCOME_KEYS[outboundResult])} />
        {grounding.length > 0 && (
          <Row
            label={t("inbox.evidence.grounding", { count: grounding.length })}
            value={grounding.map((reference) => reference.title || reference.id).filter(Boolean).join(", ")}
          />
        )}
        <Row
          label={t("inbox.evidence.title")}
          value={sseConnected ? t("inbox.evidence.syncSse") : t("inbox.evidence.syncOffline")}
        />
      </dl>
      <div className="space-y-1 border-t border-em-border px-3.5 py-2.5">
        <p aria-live="polite" className="em-tabular text-xs font-medium text-em-text-secondary">
          {narrative.provenResult}
        </p>
        <p className="text-xs text-em-text-secondary">{narrative.whereNext}</p>
        {conversation.customer_id && (
          <Link
            to={`/customers?customerId=${encodeURIComponent(conversation.customer_id)}`}
            aria-label={t("inbox.evidence.customer")}
            className="inline-flex min-h-11 items-center rounded-lg px-2 text-xs font-semibold text-em-violet-700 hover:bg-em-violet-50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none"
          >
            {t("inbox.viewCustomer")}
          </Link>
        )}
      </div>
    </details>
  );
}
