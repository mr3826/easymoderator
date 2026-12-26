/**
 * M12 D9 (SF-16): Journey-C handoff issuance from an Inbox thread.
 *
 * The backend handoff capability (TTL, uses cap, phone-match adoption) already
 * existed but had NO merchant UI caller. This button issues a one-time context
 * link for the open conversation so the merchant can send the buyer to the
 * storefront with their conversation context attached. It is gated on the SAME
 * storefront entitlement as the workspace rail; when the feature is unavailable
 * the button simply does not render (never a false affordance).
 *
 * Honesty: the link is shown only after the server issues it; copy is reported
 * truthfully; expiry is surfaced. Issuing a link never sends a message or
 * creates an order.
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Loader2, Check } from "lucide-react";
import { createStorefrontHandoffRef, getStorefrontManage } from "@/api/domains/storefront";
import { copyTextToClipboard } from "../storefront/storefrontUtils";
import { useStorefrontEntitlement } from "../shell/useStorefrontEntitlement";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

export function StorefrontHandoffButton({
  conversationId,
  onInsertLink,
  variant = "default",
  label,
}: {
  conversationId: string;
  onInsertLink?: (url: string) => void;
  /** "tool": composer tool-row presentation matching the other composer tools. */
  variant?: "default" | "tool";
  /** Label override for the tool presentation ("Buy link"). */
  label?: string;
}) {
  const { t } = useTranslation();
  const toolLabel = label ?? t("storefrontPage.handoff.issue", { defaultValue: "Shopping link" });
  const enabled = useStorefrontEntitlement();
  const [issuing, setIssuing] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestGeneration = useRef(0);

  useEffect(() => {
    requestGeneration.current += 1;
    setIssuing(false);
    setLink(null);
    setExpiresAt(null);
    setCopied(false);
    setError(null);
  }, [conversationId]);

  if (!enabled) return null;

  const issue = async () => {
    const generation = requestGeneration.current;
    const isCurrent = () => generation === requestGeneration.current;
    setIssuing(true);
    setError(null);
    try {
      const [ref, manage] = await Promise.all([
        createStorefrontHandoffRef(conversationId),
        getStorefrontManage(),
      ]);
      if (!isCurrent()) return;
      const slug = manage?.slug;
      if (!slug) {
        setError(t("storefrontPage.handoff.noStore", { defaultValue: "Create and publish your storefront first." }));
        return;
      }
      setLink(`${window.location.origin}/store/${encodeURIComponent(slug)}?ctx=${encodeURIComponent(ref.code)}`);
      setExpiresAt(ref.expires_at);
    } catch {
      if (isCurrent()) {
        setError(t("storefrontPage.handoff.issueFailed", { defaultValue: "The link could not be created. Try again." }));
      }
    } finally {
      if (isCurrent()) setIssuing(false);
    }
  };

  const copy = async () => {
    if (!link) return;
    const generation = requestGeneration.current;
    const ok = await copyTextToClipboard(link);
    if (generation !== requestGeneration.current) return;
    setCopied(ok);
    if (ok) {
      window.setTimeout(() => {
        if (generation === requestGeneration.current) setCopied(false);
      }, 4000);
    }
  };

  const isTool = variant === "tool";

  return (
    <div className={isTool ? "flex flex-none flex-col items-start gap-1" : "flex flex-col items-end gap-1"}>
      <button
        type="button"
        onClick={() => void issue()}
        disabled={issuing}
        className={isTool
          ? `inbox-tool-btn inbox-tool-optional inline-flex h-11 min-[900px]:h-8 flex-none items-center gap-1.5 rounded-[10px] px-2.5 text-[13px] font-semibold text-em-text-secondary transition-colors hover:bg-em-violet-50 hover:text-em-violet-700 disabled:opacity-60 ${FOCUS_RING}`
          : `flex min-h-11 items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-em-bg-muted text-em-text-primary hover:bg-em-border/60 transition-colors disabled:opacity-60 ${FOCUS_RING}`}
        title={isTool ? toolLabel : t("storefrontPage.handoff.issue", { defaultValue: "Create shopping link for this chat" })}
        aria-label={isTool ? toolLabel : undefined}
        data-testid="storefront-handoff-issue"
      >
        {issuing ? <Loader2 className="w-4 h-4 shrink-0 animate-spin" aria-hidden="true" /> : <Link2 className="w-4 h-4 shrink-0" aria-hidden="true" />}
        <span className={isTool ? "inbox-tool-label" : "hidden md:inline"}>{toolLabel}</span>
      </button>
      {error && <p role="alert" className="max-w-56 text-right text-xs text-em-danger-700">{error}</p>}
      {link && (
        <div className="flex max-w-64 items-center gap-1 rounded-lg border border-em-border bg-em-bg-surface p-1.5">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-em-text-secondary" title={link}>{link}</span>
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={t("storefrontPage.handoff.copy", { defaultValue: "Copy link" })}
            aria-pressed={copied}
            className={`flex min-h-9 min-w-9 items-center justify-center rounded-md bg-em-violet-700 text-white ${FOCUS_RING}`}
          >
            {copied ? <Check className="w-4 h-4" aria-hidden="true" /> : <Link2 className="w-4 h-4" aria-hidden="true" />}
          </button>
          {onInsertLink && (
            <button
              type="button"
              data-testid="storefront-handoff-insert"
              onClick={() => onInsertLink(link)}
              className={`min-h-9 shrink-0 rounded-md border border-em-border-strong bg-em-bg-muted px-2 text-xs font-medium text-em-text-primary hover:bg-em-border/60 ${FOCUS_RING}`}
            >
              {t("inbox.handoff.insertInReply")}
            </button>
          )}
        </div>
      )}
      {link && expiresAt && (
        <p className="text-xs text-em-text-secondary">
          {t("storefrontPage.handoff.expires", { defaultValue: "Expires {{date}}", date: new Date(expiresAt).toLocaleString() })}
        </p>
      )}
    </div>
  );
}
