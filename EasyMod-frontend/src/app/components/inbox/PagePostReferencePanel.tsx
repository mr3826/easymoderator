import { useEffect, useState } from "react";
import { EyeOff, FileText, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { authService } from "@/app/lib/auth";
import {
  getMetaCapabilities,
  getMetaPagePosts,
  listMetaChannels,
  type MetaCapabilities,
  type MetaChannel,
  type MetaPagePostReference,
} from "@/api/domains/meta-channels";

type PostReferenceError = "permission-denied" | "token-invalid" | "unavailable" | null;

const formatPostTime = (value: string | null): string => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

const errorKind = (error: unknown): PostReferenceError => {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "PAGE_POSTS_PERMISSION_DENIED") return "permission-denied";
  if (code === "PAGE_POSTS_TOKEN_INVALID") return "token-invalid";
  return "unavailable";
};

/**
 * Read-only reference of the merchant's own connected Page's recent published
 * posts (pages_read_engagement). Never edits the catalog, price or stock and
 * stores nothing: entries are fetched live per request for reading only.
 */
export function PagePostReferencePanel() {
  const { t } = useTranslation();
  const [shopScope, setShopScope] = useState(() => authService.getCurrentShopId() ?? "");
  const [capabilities, setCapabilities] = useState<MetaCapabilities | null>(null);
  const [connectedChannels, setConnectedChannels] = useState<MetaChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [selectedChannelId, setSelectedChannelId] = useState("");
  const [open, setOpen] = useState(false);
  const [reference, setReference] = useState<MetaPagePostReference | null>(null);
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [referenceError, setReferenceError] = useState<PostReferenceError>(null);

  useEffect(() => authService.subscribe((state) => {
    const nextShopScope = state.currentShop?.id ?? "";
    setShopScope((previous) => {
      if (previous === nextShopScope) return previous;
      setCapabilities(null);
      setConnectedChannels([]);
      setSelectedChannelId("");
      setOpen(false);
      setReference(null);
      setReferenceError(null);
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

  const enabled = capabilities?.pagePostReferenceEnabled === true;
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
    setReference(null);
    setReferenceError(null);
    if (!open || !enabled || !channelId) {
      setReferenceLoading(false);
      return undefined;
    }
    setReferenceLoading(true);
    getMetaPagePosts(channelId)
      .then((value) => { if (!cancelled) setReference(value); })
      .catch((error: unknown) => { if (!cancelled) setReferenceError(errorKind(error)); })
      .finally(() => { if (!cancelled) setReferenceLoading(false); });
    return () => { cancelled = true; };
  }, [channelId, enabled, open, shopScope]);

  if (!enabled) return null;

  return (
    <section
      data-testid="page-post-reference-panel"
      aria-labelledby="page-post-reference-title"
      className="mx-4 mb-3 shrink-0 rounded-xl border border-em-border bg-em-bg-surface p-4 md:mx-6"
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-lg bg-em-bg-muted p-2 text-em-text-secondary" aria-hidden="true">
            <FileText className="h-4 w-4" />
          </div>
          <div>
            <h2 id="page-post-reference-title" className="text-sm font-semibold text-em-text-primary">
              {t("inbox.pagePostReference.title")}
            </h2>
            <p className="mt-1 text-xs text-em-text-secondary">{t("inbox.pagePostReference.description")}</p>
          </div>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label className="sr-only" htmlFor="page-post-reference-channel">
            {t("inbox.pagePostReference.channel")}
          </label>
          <select
            id="page-post-reference-channel"
            value={channelId}
            onChange={(event) => {
              setSelectedChannelId(event.target.value);
              setOpen(false);
            }}
            disabled={channelsLoading || connectedChannels.length === 0}
            className="min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 text-sm text-em-text-primary"
          >
            {connectedChannels.length === 0 && <option value="">{t("inbox.pagePostReference.noPages")}</option>}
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
            {open ? t("inbox.pagePostReference.hide") : t("inbox.pagePostReference.open")}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-4 border-t border-em-border pt-4" data-testid="page-post-reference-results">
          {referenceLoading && (
            <div className="flex items-center gap-2 text-sm text-em-text-secondary" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t("inbox.pagePostReference.loading")}
            </div>
          )}
          {referenceError === "permission-denied" && (
            <p role="alert" className="text-sm text-em-warning-700">{t("inbox.pagePostReference.permissionDenied")}</p>
          )}
          {referenceError === "token-invalid" && (
            <p role="alert" className="text-sm text-em-warning-700">{t("inbox.pagePostReference.reconnect")}</p>
          )}
          {referenceError === "unavailable" && (
            <p role="alert" className="text-sm text-em-danger-700">{t("inbox.pagePostReference.unavailable")}</p>
          )}
          {reference && (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-em-text-secondary">
                <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("inbox.pagePostReference.readOnly")}</span>
                {reference.partial && <span className="font-semibold text-em-warning-700">{t("inbox.pagePostReference.partial")}</span>}
              </div>
              <p className="mb-3 rounded-lg bg-em-bg-muted px-3 py-2 text-xs text-em-text-secondary">
                {t("inbox.pagePostReference.sourceTruthNote")}
              </p>
              {reference.posts.length === 0 ? (
                <p className="text-sm text-em-text-secondary">{t("inbox.pagePostReference.empty")}</p>
              ) : (
                <div className="grid gap-3 lg:grid-cols-2">
                  {reference.posts.map((post) => (
                    <article key={post.postKey} className="rounded-lg border border-em-border bg-em-bg-muted p-3">
                      <p className="whitespace-pre-wrap break-words text-sm text-em-text-primary">{post.message}</p>
                      {post.createdTime && (
                        <time className="mt-2 block text-[11px] text-em-text-secondary">
                          {formatPostTime(post.createdTime)}
                        </time>
                      )}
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
