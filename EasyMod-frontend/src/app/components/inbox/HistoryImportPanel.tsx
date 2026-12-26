import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  EyeOff,
  History,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { authService } from "@/app/lib/auth";
import {
  getMetaCapabilities,
  getMetaHistoryImport,
  listMetaChannels,
  startMetaHistoryImport,
  type MetaCapabilities,
  type MetaChannel,
  type MetaHistoryImportState,
} from "@/api/domains/meta-channels";

const POLL_INTERVAL_MS = 2500;

function isActiveStatus(status: MetaHistoryImportState["status"] | undefined): boolean {
  return status === "QUEUED" || status === "RUNNING";
}

function reconnectErrorCode(code: string | undefined, kind: string | null | undefined): boolean {
  return code === "PERMISSION_DENIED"
    || code === "TOKEN_INVALID"
    || kind === "reconnect_required";
}

/**
 * Past-chat import control for the normal Inbox.
 *
 * Visible only when the server reports historyImportEnabled (env master switch
 * AND per-shop pilot allowlist). The server remains authoritative: every
 * status/start call is re-gated and tenant-scoped there. Channels connected
 * through the portfolio Login configuration get an "Import past chats" button;
 * other connected Pages get reconnect guidance because the ordinary consent
 * does not grant pages_read_engagement.
 */
export function HistoryImportPanel({ compact = false }: { compact?: boolean } = {}) {
  const panelClass = compact
    ? "shrink-0 border-b border-em-border bg-em-bg-surface p-3"
    : "mx-4 mb-3 shrink-0 rounded-xl border border-em-border bg-em-bg-surface p-4 md:mx-6";
  const { t } = useTranslation();
  const [shopScope, setShopScope] = useState(() => authService.getCurrentShopId() ?? "");
  const [capabilities, setCapabilities] = useState<MetaCapabilities | null>(null);
  const [channels, setChannels] = useState<MetaChannel[]>([]);
  const [states, setStates] = useState<Record<string, MetaHistoryImportState>>({});
  const [loading, setLoading] = useState(false);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [pendingChannelId, setPendingChannelId] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const shopScopeRef = useRef(shopScope);

  // Drop all request-local state when the authenticated shop changes so one
  // tenant's import state can never leak into another tenant's panel.
  useEffect(() => authService.subscribe((state) => {
    const nextShopScope = state.currentShop?.id ?? "";
    setShopScope((previous) => {
      if (previous === nextShopScope) return previous;
      setCapabilities(null);
      setChannels([]);
      setStates({});
      setActionErrors({});
      setStatusUnavailable(false);
      return nextShopScope;
    });
  }), []);

  useEffect(() => {
    shopScopeRef.current = shopScope;
  }, [shopScope]);

  useEffect(() => {
    let cancelled = false;
    setCapabilities(null);
    getMetaCapabilities()
      .then((value) => { if (!cancelled) setCapabilities(value); })
      .catch(() => { if (!cancelled) setCapabilities(null); });
    return () => { cancelled = true; };
  }, [shopScope]);

  const enabled = capabilities?.historyImportEnabled === true;

  useEffect(() => {
    if (!enabled) {
      setChannels([]);
      setStates({});
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setStatusUnavailable(false);
    listMetaChannels()
      .then(async (list) => {
        if (cancelled) return;
        const connectedFacebook = list.filter(
          (channel) => channel.platform === "facebook" && channel.status === "CONNECTED",
        );
        setChannels(connectedFacebook);
        const results = await Promise.allSettled(
          connectedFacebook.map((channel) => getMetaHistoryImport(channel.id)),
        );
        if (cancelled) return;
        const nextStates: Record<string, MetaHistoryImportState> = {};
        let failed = false;
        results.forEach((outcome, index) => {
          const channelId = connectedFacebook[index]?.id;
          if (!channelId) return;
          if (outcome.status === "fulfilled") nextStates[channelId] = outcome.value;
          else failed = true;
        });
        setStates(nextStates);
        setStatusUnavailable(failed && Object.keys(nextStates).length === 0);
      })
      .catch(() => {
        if (cancelled) return;
        setChannels([]);
        setStatusUnavailable(true);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [enabled, shopScope]);

  const activeChannelIds = useMemo(
    () => channels
      .filter((channel) => isActiveStatus(states[channel.id]?.status))
      .map((channel) => channel.id),
    [channels, states],
  );
  const activeKey = activeChannelIds.join(",");

  useEffect(() => {
    if (!enabled || !activeKey) return undefined;
    const ids = activeKey.split(",").filter(Boolean);
    let cancelled = false;
    const poll = async () => {
      const results = await Promise.allSettled(ids.map((id) => getMetaHistoryImport(id)));
      if (cancelled || shopScopeRef.current !== shopScope) return;
      setStates((previous) => {
        const next = { ...previous };
        results.forEach((outcome, index) => {
          const id = ids[index];
          if (outcome.status === "fulfilled" && id) next[id] = outcome.value;
        });
        return next;
      });
    };
    const timer = window.setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, activeKey, shopScope]);

  const refreshChannel = useCallback(async (channelId: string) => {
    try {
      const value = await getMetaHistoryImport(channelId);
      setStates((previous) => ({ ...previous, [channelId]: value }));
    } catch {
      setActionErrors((previous) => ({ ...previous, [channelId]: t("inbox.historyImport.unavailable") }));
    }
  }, [t]);

  const handleStart = useCallback(async (channelId: string) => {
    setPendingChannelId(channelId);
    setActionErrors((previous) => {
      const next = { ...previous };
      delete next[channelId];
      return next;
    });
    try {
      const value = await startMetaHistoryImport(channelId);
      setStates((previous) => ({ ...previous, [channelId]: value }));
    } catch (err: unknown) {
      const responseCode = (err as { response?: { data?: { code?: string; error?: { code?: string } } } })
        ?.response?.data;
      const code = responseCode?.code || responseCode?.error?.code;
      const message = code === "HISTORY_IMPORT_PORTFOLIO_REQUIRED"
        ? t("inbox.historyImport.reconnectPage")
        : t("inbox.historyImport.errorGeneric");
      setActionErrors((previous) => ({ ...previous, [channelId]: message }));
      await refreshChannel(channelId);
    } finally {
      setPendingChannelId(null);
    }
  }, [refreshChannel, t]);

  if (!enabled) return null;

  // Docked under the queue rows: collapsed to ONE line by default so the row
  // targets (8 at 1440×900, 6 at 1366×768) are kept; expanding is opt-in.
  const compactShell = (body: ReactNode, summaryExtra?: ReactNode) => (
    <details
      data-testid="history-import-panel"
      className="group shrink-0 border-b border-em-border/70 bg-em-bg-surface last:border-b-0"
    >
      <summary
        data-testid="history-import-toggle"
        className="flex h-9 cursor-pointer list-none items-center gap-2 px-3 text-xs font-semibold text-em-text-primary [&::-webkit-details-marker]:hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-em-focus-light"
      >
        <History className="h-3.5 w-3.5 shrink-0 text-em-text-secondary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t("inbox.historyImport.title")}</span>
        {summaryExtra}
        <ChevronDown
          className="h-3.5 w-3.5 shrink-0 text-em-text-secondary transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="border-t border-em-border/60 p-3">{body}</div>
    </details>
  );

  if (loading) {
    const statusNode = (
      <div className="flex items-center gap-2 text-sm text-em-text-secondary" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        {t("inbox.historyImport.loading")}
      </div>
    );
    if (compact) return compactShell(statusNode);
    return (
      <section
        data-testid="history-import-panel"
        aria-labelledby="history-import-title"
        className={panelClass}
      >
        {statusNode}
      </section>
    );
  }
  if (channels.length === 0) return null;

  const body = (
    <>
      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-lg bg-em-bg-muted p-2 text-em-text-secondary" aria-hidden="true">
          <History className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 id="history-import-title" className="text-sm font-semibold text-em-text-primary">
            {t("inbox.historyImport.title")}
          </h2>
          <p className="mt-1 text-xs text-em-text-secondary">{t("inbox.historyImport.description")}</p>
        </div>
      </div>

      {statusUnavailable && (
        <p role="alert" className="mt-3 text-sm text-em-danger-700">
          {t("inbox.historyImport.unavailable")}
        </p>
      )}

      <div className="mt-4 space-y-3">
        {channels.map((channel) => {
          const state = states[channel.id];
          const isPortfolio = channel.connectionPath === "portfolio";
          const actionError = actionErrors[channel.id];
          const active = isActiveStatus(state?.status);
          const completed = state?.status === "COMPLETED";
          const failed = state?.status === "FAILED";
          const progress = state?.progress;
          const errorNeedsReconnect = failed
            && reconnectErrorCode(state?.error?.code, state?.error?.kind);
          return (
            <div
              key={channel.id}
              data-testid={`history-import-channel-${channel.id}`}
              className="rounded-lg border border-em-border bg-em-bg-muted p-3"
            >
              <div className={compact ? "flex flex-col gap-2" : "flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"}>
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-em-text-primary">{channel.displayName}</p>
                  <p className="text-[11px] text-em-text-secondary">{t("inbox.historyImport.partialNote")}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {!isPortfolio && (
                    <span className="text-xs text-em-text-secondary">{t("inbox.historyImport.reconnectPage")}</span>
                  )}
                  {isPortfolio && !completed && (
                    <button
                      type="button"
                      data-testid={`history-import-start-${channel.id}`}
                      onClick={() => { void handleStart(channel.id); }}
                      disabled={pendingChannelId !== null || active}
                      className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-em-border-strong bg-em-bg-surface px-4 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {pendingChannelId === channel.id || active ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : failed ? (
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <History className="h-4 w-4" aria-hidden="true" />
                      )}
                      {active
                        ? t("inbox.historyImport.running")
                        : failed
                          ? t("inbox.historyImport.retry")
                          : t("inbox.historyImport.action")}
                    </button>
                  )}
                </div>
              </div>

              {isPortfolio && state && state.status !== "NOT_STARTED" && (
                <div className="mt-2 text-xs text-em-text-secondary" role="status" aria-live="polite">
                  {state.status === "QUEUED" && <span>{t("inbox.historyImport.queued")}</span>}
                  {state.status === "RUNNING" && (
                    <span>
                      {t("inbox.historyImport.running")} · {t("inbox.historyImport.progress", {
                        conversations: progress?.conversationsImported ?? 0,
                        messages: progress?.messagesImported ?? 0,
                      })}
                    </span>
                  )}
                  {completed && (
                    <span className="inline-flex items-center gap-1.5 text-em-success-700">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      {t("inbox.historyImport.completed")} · {t("inbox.historyImport.progress", {
                        conversations: progress?.conversationsImported ?? 0,
                        messages: progress?.messagesImported ?? 0,
                      })}
                    </span>
                  )}
                </div>
              )}

              {isPortfolio && completed && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-em-text-secondary">
                  <EyeOff className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("inbox.historyImport.viewOnlyNote")}</span>
                </p>
              )}

              {isPortfolio && failed && (
                <p role="alert" className="mt-2 flex items-start gap-1.5 text-sm text-em-danger-700">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    {errorNeedsReconnect
                      ? t("inbox.historyImport.reconnectRequired")
                      : t("inbox.historyImport.errorGeneric")}
                  </span>
                </p>
              )}

              {actionError && (
                <p role="alert" className="mt-2 text-sm text-em-danger-700">{actionError}</p>
              )}
            </div>
          );
        })}
      </div>
    </>
  );

  if (compact) {
    return compactShell(
      body,
      statusUnavailable ? (
        <span className="shrink-0 text-xs font-medium text-em-danger-700">
          {t("inbox.historyImport.unavailable")}
        </span>
      ) : undefined,
    );
  }

  return (
    <section
      data-testid="history-import-panel"
      aria-labelledby="history-import-title"
      className={panelClass}
    >
      {body}
    </section>
  );
}
