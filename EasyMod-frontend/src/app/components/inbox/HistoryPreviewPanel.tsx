import { useEffect, useState } from "react";
import { Clock3, EyeOff, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { authService } from "@/app/lib/auth";
import {
  getMetaCapabilities,
  getMetaHistoryPreview,
  listMetaChannels,
  type MetaCapabilities,
  type MetaChannel,
  type MetaHistoryPreview,
} from "@/api/domains/meta-channels";

const formatPreviewTime = (value: string | null): string => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

export function HistoryPreviewPanel() {
  const { t } = useTranslation();
  const [shopScope, setShopScope] = useState(() => authService.getCurrentShopId() ?? "");
  const [capabilities, setCapabilities] = useState<MetaCapabilities | null>(null);
  const [connectedChannels, setConnectedChannels] = useState<MetaChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [selectedChannelId, setSelectedChannelId] = useState("");
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<MetaHistoryPreview | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);

  // Clear every preview value when the authenticated shop changes. This panel
  // deliberately uses request-local state instead of a private query cache so
  // auth.ts can never invalidate one tenant while retaining another tenant's
  // messages in memory.
  useEffect(() => authService.subscribe((state) => {
    const nextShopScope = state.currentShop?.id ?? "";
    setShopScope((previous) => {
      if (previous === nextShopScope) return previous;
      setCapabilities(null);
      setConnectedChannels([]);
      setSelectedChannelId("");
      setOpen(false);
      setHistory(null);
      setHistoryError(false);
      return nextShopScope;
    });
  }), []);

  useEffect(() => {
    let cancelled = false;
    setCapabilities(null);
    getMetaCapabilities()
      .then((value) => { if (!cancelled) setCapabilities(value); })
      .catch(() => { if (!cancelled) setCapabilities(null); });
    return () => { cancelled = true; };
  }, [shopScope]);

  const enabled = capabilities?.historyPreviewEnabled === true;
  useEffect(() => {
    if (!enabled) {
      setConnectedChannels([]);
      setChannelsLoading(false);
      return undefined;
    }
    let cancelled = false;
    setChannelsLoading(true);
    listMetaChannels()
      .then((channels) => {
        if (cancelled) return;
        setConnectedChannels(channels.filter(
          (channel) => channel.platform === "facebook" && channel.status === "CONNECTED",
        ));
      })
      .catch(() => { if (!cancelled) setConnectedChannels([]); })
      .finally(() => { if (!cancelled) setChannelsLoading(false); });
    return () => { cancelled = true; };
  }, [enabled, shopScope]);

  const channelId = selectedChannelId || connectedChannels[0]?.id || "";
  useEffect(() => {
    let cancelled = false;
    setHistory(null);
    setHistoryError(false);
    if (!open || !enabled || !channelId) {
      setHistoryLoading(false);
      return undefined;
    }
    setHistoryLoading(true);
    getMetaHistoryPreview(channelId)
      .then((value) => { if (!cancelled) setHistory(value); })
      .catch(() => { if (!cancelled) setHistoryError(true); })
      .finally(() => { if (!cancelled) setHistoryLoading(false); });
    return () => { cancelled = true; };
  }, [channelId, enabled, open, shopScope]);

  if (!enabled) return null;

  return (
    <section
      data-testid="history-preview-panel"
      aria-labelledby="history-preview-title"
      className="mx-4 mb-3 shrink-0 rounded-xl border border-em-border bg-em-bg-surface p-4 md:mx-6"
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-lg bg-em-bg-muted p-2 text-em-text-secondary" aria-hidden="true">
            <Clock3 className="h-4 w-4" />
          </div>
          <div>
            <h2 id="history-preview-title" className="text-sm font-semibold text-em-text-primary">
              {t("inbox.historyPreview.title")}
            </h2>
            <p className="mt-1 text-xs text-em-text-secondary">{t("inbox.historyPreview.description")}</p>
          </div>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label className="sr-only" htmlFor="history-preview-channel">
            {t("inbox.historyPreview.channel")}
          </label>
          <select
            id="history-preview-channel"
            value={channelId}
            onChange={(event) => {
              setSelectedChannelId(event.target.value);
              setOpen(false);
            }}
            disabled={channelsLoading || connectedChannels.length === 0}
            className="min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 text-sm text-em-text-primary"
          >
            {connectedChannels.length === 0 && <option value="">{t("inbox.historyPreview.noPages")}</option>}
            {connectedChannels.map((channel) => (
              <option key={channel.id} value={channel.id}>{channel.displayName}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setOpen((current) => !current)}
            disabled={!channelId || channelsLoading}
            className="min-h-11 rounded-lg border border-em-border-strong bg-em-bg-muted px-4 text-sm font-semibold text-em-text-primary hover:bg-em-bg-surface disabled:cursor-not-allowed disabled:opacity-50"
          >
            {open ? t("inbox.historyPreview.hide") : t("inbox.historyPreview.open")}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-4 border-t border-em-border pt-4" data-testid="history-preview-results">
          {historyLoading && (
            <div className="flex items-center gap-2 text-sm text-em-text-secondary" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t("inbox.historyPreview.loading")}
            </div>
          )}
          {historyError && (
            <p role="alert" className="text-sm text-em-danger-700">{t("inbox.historyPreview.unavailable")}</p>
          )}
          {history && (
            <>
              <div className="mb-3 flex items-center gap-2 text-xs text-em-text-secondary">
                <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("inbox.historyPreview.readOnly")}</span>
                {history.partial && <span className="font-semibold text-em-warning-700">{t("inbox.historyPreview.partial")}</span>}
              </div>
              {history.threads.length === 0 ? (
                <p className="text-sm text-em-text-secondary">{t("inbox.historyPreview.empty")}</p>
              ) : (
                <div className="grid gap-3 lg:grid-cols-2">
                  {history.threads.map((thread) => (
                    <article key={thread.threadKey} className="rounded-lg border border-em-border bg-em-bg-muted p-3">
                      <header className="mb-2 flex items-center justify-between gap-3">
                        <h3 className="text-sm font-semibold text-em-text-primary">{thread.participantLabel}</h3>
                        <time className="text-[11px] text-em-text-secondary">{formatPreviewTime(thread.updatedTime)}</time>
                      </header>
                      <div className="space-y-2">
                        {thread.messages.map((message) => (
                          <p
                            key={message.messageKey}
                            className={`rounded-lg px-3 py-2 text-sm ${message.direction === "outbound" ? "ml-8 bg-em-violet-100 text-em-text-primary" : "mr-8 bg-em-bg-surface text-em-text-primary"}`}
                          >
                            {message.text}
                          </p>
                        ))}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
