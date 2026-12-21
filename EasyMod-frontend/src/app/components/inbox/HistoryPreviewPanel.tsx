import { useState } from "react";
import { Clock3, EyeOff, Loader2 } from "lucide-react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  getMetaCapabilities,
  getMetaHistoryPreview,
  listMetaChannels,
  type MetaChannel,
} from "@/api/domains/meta-channels";

const formatPreviewTime = (value: string | null): string => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

function HistoryPreviewContent() {
  const { t } = useTranslation();
  const [selectedChannelId, setSelectedChannelId] = useState("");
  const [open, setOpen] = useState(false);
  const capabilitiesQuery = useQuery({
    queryKey: ["channel-capabilities"],
    queryFn: getMetaCapabilities,
    retry: false,
  });
  const enabled = capabilitiesQuery.data?.historyPreviewEnabled === true;
  const channelsQuery = useQuery<MetaChannel[]>({
    queryKey: ["channels", "history-preview"],
    queryFn: listMetaChannels,
    enabled,
    retry: false,
  });
  const connectedChannels = (channelsQuery.data ?? []).filter(
    (channel) => channel.platform === "facebook" && channel.status === "CONNECTED",
  );
  const channelId = selectedChannelId || connectedChannels[0]?.id || "";
  const historyQuery = useQuery({
    queryKey: ["meta-history-preview", channelId],
    queryFn: () => getMetaHistoryPreview(channelId),
    enabled: open && enabled && Boolean(channelId),
    retry: false,
  });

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
            disabled={channelsQuery.isLoading || connectedChannels.length === 0}
            className="min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 text-sm text-em-text-primary"
          >
            {connectedChannels.length === 0 && <option value="">{t("inbox.historyPreview.noPages")}</option>}
            {connectedChannels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                {channel.displayName}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setOpen((current) => !current)}
            disabled={!channelId || channelsQuery.isLoading}
            className="min-h-11 rounded-lg border border-em-border-strong bg-em-bg-muted px-4 text-sm font-semibold text-em-text-primary hover:bg-em-bg-surface disabled:cursor-not-allowed disabled:opacity-50"
          >
            {open ? t("inbox.historyPreview.hide") : t("inbox.historyPreview.open")}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-4 border-t border-em-border pt-4" data-testid="history-preview-results">
          {historyQuery.isLoading && (
            <div className="flex items-center gap-2 text-sm text-em-text-secondary" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t("inbox.historyPreview.loading")}
            </div>
          )}
          {historyQuery.isError && (
            <p role="alert" className="text-sm text-em-danger-700">{t("inbox.historyPreview.unavailable")}</p>
          )}
          {historyQuery.data && (
            <>
              <div className="mb-3 flex items-center gap-2 text-xs text-em-text-secondary">
                <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("inbox.historyPreview.readOnly")}</span>
                {historyQuery.data.partial && <span className="font-semibold text-em-warning-700">{t("inbox.historyPreview.partial")}</span>}
              </div>
              {historyQuery.data.threads.length === 0 ? (
                <p className="text-sm text-em-text-secondary">{t("inbox.historyPreview.empty")}</p>
              ) : (
                <div className="grid gap-3 lg:grid-cols-2">
                  {historyQuery.data.threads.map((thread) => (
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

export function HistoryPreviewPanel() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <HistoryPreviewContent />
    </QueryClientProvider>
  );
}
