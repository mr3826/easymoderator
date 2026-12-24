/**
 * useMetaChannelConnection — behaviour-preserving extraction of the OAuth /
 * health / consent / purpose-label logic that used to live inline in
 * ChatSettings.tsx (ADR-0013 §9, PROPOSED_ARCHITECTURE §4).
 *
 * Every state transition and side effect is ported verbatim from ChatSettings
 * so the legacy surface keeps byte-identical behaviour. This hook owns no
 * markup: ChatSettings renders it through ChannelConnectionManager, and the
 * redesigned ChannelsOverview / ChannelDetail reuse the per-channel actions.
 */
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  listMetaChannels,
  getMetaCapabilities,
  initiateMetaOAuth,
  handleMetaOAuthCallback,
  connectMetaAsset,
  pingMetaChannel,
  disconnectMetaChannel,
  reconnectMetaChannel,
  getMetaChannelConsentSummary,
  updateMetaChannelPurposeLabel,
  channelQueryKeys,
  type MetaChannel,
  type MetaCapabilities,
  type MetaConnectionPath,
  type MetaOAuthCallbackResult,
  type MetaOAuthAsset,
  type MetaChannelConsentSummary,
} from "@/api/domains/meta-channels";
import { getMetaErrorMessage, extractMetaApiError } from "@/lib/meta/error-messages";
import { getErrorMessage } from "@shared/lib/http/errors";
import {
  OAUTH_NONCE_KEY,
  OAUTH_PENDING_KEY,
  OAUTH_SAMETAB_MARKER_KEY,
  OAUTH_POPUP_FEATURES,
} from "./oauthKeys";

// Single source of truth lives in ./oauthKeys (leaf module so route
// containers can import it without this hook's module graph). Re-exported for
// existing consumers/tests that import the keys from the hook module.
export { OAUTH_NONCE_KEY, OAUTH_PENDING_KEY, OAUTH_SAMETAB_MARKER_KEY };

export interface ActiveOAuth {
  step: "connecting" | "page-select";
  reconnectChannelId?: string;
  reconnectAssetId?: string | null;
  /** Sanitized backend stage classification; only meaningful when pages is empty. */
  discoveryReason?: string | null;
  /** Correlation id safe to surface to the merchant for support. */
  supportRef?: string | null;
  portfolios?: MetaOAuthCallbackResult["portfolios"];
  portfolioDiscovery?: MetaOAuthCallbackResult["portfolioDiscovery"];
}

/** postMessage / BroadcastChannel payload from the OAuth callback page. */
interface OAuthMessagePayload {
  type?: string;
  code?: string;
  state?: string;
  error?: string;
}

export interface UseMetaChannelConnectionResult {
  channels: MetaChannel[];
  isLoading: boolean;
  loadError: string | null;
  fetchChannels: () => Promise<boolean>;

  activeOAuth: ActiveOAuth | null;
  availablePages: MetaOAuthAsset[];
  selectedPageIds: Set<string>;
  isConnectingPage: boolean;
  handleConnect: (connectionPath?: MetaConnectionPath) => Promise<void>;
  portfolioDiscoveryEnabled: boolean;
  historyPreviewEnabled: boolean;
  handleCancelOAuth: () => void;
  handleRetryOAuthAssetLookup: () => void;
  togglePageSelection: (pageId: string) => void;
  handleConnectPages: () => Promise<void>;

  testingId: string | null;
  disconnectingId: string | null;
  confirmDisconnect: MetaChannel | null;
  setConfirmDisconnect: Dispatch<SetStateAction<MetaChannel | null>>;
  handleTestPipeline: (channelId: string) => Promise<void>;
  handleDisconnect: (channel: MetaChannel) => Promise<void>;
  handleReconnect: (channel: MetaChannel) => Promise<void>;

  consentByChannelId: Record<string, MetaChannelConsentSummary>;
  expandedConsentChannelId: string | null;
  setExpandedConsentChannelId: Dispatch<SetStateAction<string | null>>;
  loadingConsentId: string | null;
  handleToggleConsent: (channelId: string) => Promise<void>;

  savingLabelId: string | null;
  handleSavePurposeLabel: (
    channelId: string,
    rawLabel: string,
    currentLabel: string | null,
  ) => Promise<void>;

  permissionsExpanded: boolean;
  setPermissionsExpanded: Dispatch<SetStateAction<boolean>>;
}

export function useMetaChannelConnection(): UseMetaChannelConnectionResult {
  const { t, i18n } = useTranslation();

  // Surface the *real* reason a Meta connect/callback failed to the merchant in
  // plain language (mapped headline from the Meta error). The raw backend/Graph
  // message is never shown — it leaks tokens, scopes, and internal verbs — but
  // it is always logged for support/QA, alongside any server correlation id.
  const reportConnectError = (context: string, err: unknown) => {
    const { code, message } = extractMetaApiError(err);
    const lang = i18n.language?.startsWith("en") ? "en" : "bn";
    const friendly = getMetaErrorMessage(code, message, lang);
    const requestId = (err as { response?: { data?: { requestId?: unknown } } })?.response?.data?.requestId;
    const supportRef = typeof requestId === "string" ? requestId.slice(0, 64) : null;
    console.error(`[Meta connect] ${context} failed`, { code, message, supportRef, err });
    const hint = t("channels.errors.supportHint", "If it keeps failing, contact support and share this reference.");
    toast.error(friendly, {
      description: supportRef ? `${hint} (${t("channels.noPages.support", { ref: supportRef })})` : hint,
      duration: 12000,
    });
  };

  // Single source of truth: the channel list is the shared react-query cache
  // entry (Overview/Detail/Manager all observe it), so post-connect state can
  // never diverge into "connected card + empty state" (defect 2).
  const queryClient = useQueryClient();
  const channelsQuery = useQuery({
    queryKey: channelQueryKeys.list(),
    queryFn: listMetaChannels,
  });
  const channels = useMemo(
    () =>
      (channelsQuery.data ?? []).filter(
        (channel) => channel.platform === "facebook" && channel.status !== "DISCONNECTED",
      ),
    [channelsQuery.data],
  );
  const isLoading = channelsQuery.isLoading;
  const uiLang = i18n.language?.startsWith("en") ? "en" : "bn";
  const loadError = channelsQuery.isError
    ? getMetaErrorMessage(
        extractMetaApiError(channelsQuery.error).code,
        extractMetaApiError(channelsQuery.error).message,
        uiLang,
      )
    : null;

  // Capabilities are server-derived and fail closed while loading or when the
  // endpoint is unavailable. The fallback keeps legacy test doubles and older
  // clients safe without exposing a new control.
  const capabilitiesQueryKey = typeof channelQueryKeys.capabilities === "function"
    ? channelQueryKeys.capabilities()
    : (["channel-capabilities"] as const);
  const capabilitiesQueryFn = typeof getMetaCapabilities === "function"
    ? getMetaCapabilities
    : async (): Promise<MetaCapabilities> => ({
        portfolioDiscoveryEnabled: false,
        portfolioReason: null,
        historyPreviewEnabled: false, pagePostReferenceEnabled: false,
      });
  const capabilitiesQuery = useQuery({
    queryKey: capabilitiesQueryKey,
    queryFn: capabilitiesQueryFn,
  });
  const portfolioDiscoveryEnabled = capabilitiesQuery.data?.portfolioDiscoveryEnabled === true;
  const historyPreviewEnabled = capabilitiesQuery.data?.historyPreviewEnabled === true;

  const [activeOAuth, setActiveOAuth] = useState<ActiveOAuth | null>(null);
  const [availablePages, setAvailablePages] = useState<MetaOAuthAsset[]>([]);
  const [selectedPageIds, setSelectedPageIds] = useState<Set<string>>(new Set());
  const [tempToken, setTempToken] = useState("");
  const [isConnectingPage, setIsConnectingPage] = useState(false);
  const oauthPopupRef = useRef<Window | null>(null);
  const oauthListenerRef = useRef<((e: MessageEvent) => void) | null>(null);
  const oauthInProgressRef = useRef(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState<MetaChannel | null>(null);
  const [consentByChannelId, setConsentByChannelId] = useState<
    Record<string, MetaChannelConsentSummary>
  >({});
  const [expandedConsentChannelId, setExpandedConsentChannelId] = useState<string | null>(null);
  const [loadingConsentId, setLoadingConsentId] = useState<string | null>(null);
  const [permissionsExpanded, setPermissionsExpanded] = useState(false);
  const [savingLabelId, setSavingLabelId] = useState<string | null>(null);

  const mergeAssetsById = (pages: MetaOAuthAsset[]): MetaOAuthAsset[] => {
    const byId = new Map<string, MetaOAuthAsset>();
    for (const page of pages) {
      const existing = byId.get(page.id);
      if (!existing || (page.connectable && !existing.connectable)) byId.set(page.id, page);
    }
    return [...byId.values()];
  };

  const applyOAuthCallbackResult = (
    result: MetaOAuthCallbackResult,
    reconnectChannelId?: string,
    reconnectAssetFallback?: string | null,
  ) => {
    const pages = mergeAssetsById(result.pages ?? []);
    const reconnectAssetId = result.reconnectAssetId || reconnectAssetFallback || null;
    const reconnectPage = reconnectAssetId
      ? pages.find((page) => page.id === reconnectAssetId)
      : undefined;
    setAvailablePages(pages);
    setSelectedPageIds(reconnectPage ? new Set([reconnectPage.id]) : new Set());
    setTempToken(result.tempToken);
    setActiveOAuth({
      step: "page-select",
      reconnectChannelId,
      reconnectAssetId,
      discoveryReason: result.discoveryReason ?? null,
      supportRef: result.supportRef ?? null,
      portfolios: result.portfolios ?? [],
      portfolioDiscovery: result.portfolioDiscovery,
    });
  };

  const handleSavePurposeLabel = async (
    channelId: string,
    rawLabel: string,
    currentLabel: string | null,
  ) => {
    const next = rawLabel.trim().slice(0, 64);
    const normalized = next.length === 0 ? null : next;
    if ((currentLabel ?? null) === normalized) return;

    try {
      setSavingLabelId(channelId);
      const updated = await updateMetaChannelPurposeLabel(channelId, normalized);
      queryClient.setQueryData<MetaChannel[]>(channelQueryKeys.list(), (prev) =>
        (prev ?? []).map((c) => (c.id === channelId ? updated : c)),
      );
      toast.success(
        normalized
          ? t("channels.label.updated", { label: normalized })
          : t("channels.label.cleared"),
      );
    } catch (error: unknown) {
      const msg = getErrorMessage(error, t("channels.label.updateFailed"));
      toast.error(msg);
    } finally {
      setSavingLabelId(null);
    }
  };

  // Refreshes the SHARED cache entry; the boolean contract is preserved so the
  // existing "saved but could not refresh" throw path and Retry buttons work.
  const fetchChannels = async (): Promise<boolean> => {
    const result = await channelsQuery.refetch();
    return !result.isError;
  };

  useEffect(() => {
    const oauthError = sessionStorage.getItem("oauth_error");
    if (oauthError) {
      sessionStorage.removeItem("oauth_error");
      toast.error(oauthError);
    }
    return () => {
      if (oauthListenerRef.current) {
        window.removeEventListener("message", oauthListenerRef.current);
      }
    };
  }, []);

  // Resume a same-tab OAuth return (popup blocked / mobile custom tab):
  // OAuthCallbackPage stashed the single-use {code,state}; the nonce check
  // below re-applies the same CSRF binding the popup path uses.
  useEffect(() => {
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(OAUTH_PENDING_KEY);
      if (raw) sessionStorage.removeItem(OAUTH_PENDING_KEY);
    } catch {
      return;
    }
    if (!raw) return;

    let pending: { code?: string; state?: string; channelId?: string } = {};
    try {
      pending = JSON.parse(raw);
    } catch {
      return;
    }
    const { code, state, channelId } = pending;

    let expectedNonce: string | null = null;
    try {
      expectedNonce = sessionStorage.getItem(OAUTH_NONCE_KEY);
      sessionStorage.removeItem(OAUTH_NONCE_KEY);
    } catch {
      /* storage unavailable — nonce check fails below */
    }
    if (
      typeof code !== "string" ||
      typeof state !== "string" ||
      !expectedNonce ||
      state !== expectedNonce
    ) {
      toast.error(
        t("channels.errors.oauthStateMismatch", "OAuth validation failed — please try again"),
      );
      return;
    }

      oauthInProgressRef.current = true;
      setActiveOAuth({ step: "connecting", reconnectChannelId: channelId });
      handleMetaOAuthCallback(code, state)
      .then((result) => {
        applyOAuthCallbackResult(result, channelId);
      })
      .catch((err) => {
        reportConnectError("OAuth callback", err);
        setActiveOAuth(null);
      })
      .finally(() => {
        oauthInProgressRef.current = false;
      });
    // Mount-only resume; everything referenced below is stable per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (activeOAuth?.step !== "connecting") return;
    const interval = setInterval(() => {
      if (oauthPopupRef.current?.closed) {
        clearInterval(interval);
        if (oauthListenerRef.current) {
          window.removeEventListener("message", oauthListenerRef.current);
          oauthListenerRef.current = null;
        }
        setActiveOAuth(null);
        oauthInProgressRef.current = false;
      }
    }, 500);
    return () => clearInterval(interval);
  }, [activeOAuth?.step]);

  // Single Facebook connect flow — one popup, then a multi-select page picker so
  // the merchant can connect one OR several Facebook Pages at once.
  const handleConnect = async (connectionPath: MetaConnectionPath = "ordinary") => {
    if (oauthInProgressRef.current) {
      toast.error(t("channels.errors.oauthInProgress"));
      return;
    }
    oauthInProgressRef.current = true;
    // Open the popup SYNCHRONOUSLY within the click's user activation. The
    // old order (await initiate → window.open) loses user activation, which
    // mobile browsers block outright — and the Errand Label recording showed
    // merchants stuck in exactly that retry loop.
    const popup = window.open("about:blank", "meta_oauth", OAUTH_POPUP_FEATURES);
    try {
      sessionStorage.removeItem("easymod_oauth_channel_id");
      sessionStorage.removeItem(OAUTH_PENDING_KEY);
      const { redirectUrl } = connectionPath === "portfolio"
        ? await initiateMetaOAuth("facebook", { connectionPath })
        : await initiateMetaOAuth("facebook");

      try {
        const urlState = new URL(redirectUrl).searchParams.get("state");
        if (urlState) sessionStorage.setItem(OAUTH_NONCE_KEY, urlState);
      } catch {
        /* non-critical */
      }
      sessionStorage.setItem("easymod_oauth_channel_type", "facebook");

      if (!popup) {
        // Popup blocked (mobile custom-tab flows included): fall back to a
        // same-tab redirect. The marker tells OAuthCallbackPage this is a
        // genuine same-tab return (not a COOP-severed popup), and it writes
        // the pending code for the auto-mounted resume on /manage-shop/channels.
        sessionStorage.setItem(OAUTH_SAMETAB_MARKER_KEY, "1");
        window.location.assign(redirectUrl);
        return; // navigation owns the rest of the flow now
      }
      // A popup really opened → this is not a same-tab flow; clear any stale
      // marker so a later COOP-severed popup cannot be misread as one.
      try {
        sessionStorage.removeItem(OAUTH_SAMETAB_MARKER_KEY);
      } catch { /* storage unavailable */ }
      oauthPopupRef.current = popup;
      // jsdom mocks may lack location; real about:blank popups always have it.
      if (popup.location) popup.location.href = redirectUrl;
      setActiveOAuth({ step: "connecting" });

      const bc = new BroadcastChannel("easymod_oauth");
      const cleanup = () => {
        window.removeEventListener("message", handler);
        bc.close();
        oauthListenerRef.current = null;
        oauthInProgressRef.current = false;
      };

      const processPayload = (data: OAuthMessagePayload) => {
        if (data?.type === "OAUTH_SUCCESS") {
          const expectedNonce = sessionStorage.getItem(OAUTH_NONCE_KEY);
          sessionStorage.removeItem(OAUTH_NONCE_KEY);
          if (!expectedNonce || data.state !== expectedNonce) {
            toast.error(
              t(
                "channels.errors.oauthStateMismatch",
                "OAuth validation failed — please try again",
              ),
            );
            sessionStorage.removeItem("easymod_oauth_channel_id");
            setActiveOAuth(null);
            cleanup();
            return;
          }

          if (typeof data.code !== "string" || typeof data.state !== "string") {
            toast.error(t("channels.errors.connectionFailed", "সংযোগ ব্যর্থ"));
            setActiveOAuth(null);
            cleanup();
            return;
          }

          handleMetaOAuthCallback(data.code, data.state)
            .then((result) => {
              applyOAuthCallbackResult(result);
            })
            .catch((err) => {
              reportConnectError("OAuth callback", err);
              setActiveOAuth(null);
            });
        } else if (data?.type === "OAUTH_ERROR") {
          sessionStorage.removeItem(OAUTH_NONCE_KEY);
          sessionStorage.removeItem("easymod_oauth_channel_id");
          // Never surface a raw OAuth error token (e.g. "access_denied") to
          // merchants; map the known case and keep everything else generic.
          toast.error(
            data.error === "access_denied"
              ? t("oauthCallback.cancelled", "Facebook authorization was cancelled. No Page was connected.")
              : t("oauthCallback.providerError", "Facebook couldn't complete the authorization. Try once more; if it continues, contact support."),
          );
          setActiveOAuth(null);
        }
        cleanup();
      };

      const handler = (e: MessageEvent) => {
        if (e.origin !== window.location.origin) return;
        if (oauthPopupRef.current && e.source !== oauthPopupRef.current) return;
        processPayload(e.data);
      };
      bc.onmessage = (e) => processPayload(e.data);
      oauthListenerRef.current = handler;
      window.addEventListener("message", handler);
    } catch {
      popup?.close();
      sessionStorage.removeItem(OAUTH_NONCE_KEY);
      sessionStorage.removeItem("easymod_oauth_channel_id");
      oauthInProgressRef.current = false;
      toast.error(t("channels.errors.oauthInitFailed", "সংযোগ শুরু করা যায়নি"));
    }
  };

  const handleCancelOAuth = () => {
    oauthPopupRef.current?.close();
    oauthInProgressRef.current = false;
    if (oauthListenerRef.current) {
      window.removeEventListener("message", oauthListenerRef.current);
      oauthListenerRef.current = null;
    }
    sessionStorage.removeItem(OAUTH_NONCE_KEY);
    sessionStorage.removeItem("easymod_oauth_channel_id");
    setActiveOAuth(null);
    setAvailablePages([]);
    setSelectedPageIds(new Set());
    setTempToken("");
  };

  const handleRetryOAuthAssetLookup = () => {
    handleCancelOAuth();
    setTimeout(() => void handleConnect(), 0);
  };

  const togglePageSelection = (pageId: string) => {
    const page = availablePages.find((candidate) => candidate.id === pageId);
    if (page?.connectable !== true) return;
    if (activeOAuth?.reconnectAssetId && pageId !== activeOAuth.reconnectAssetId) return;

    setSelectedPageIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  };

  const handleConnectPages = async () => {
    const pagesToConnect = availablePages.filter(
      (page) => selectedPageIds.has(page.id) && page.connectable === true,
    );
    if (!activeOAuth || pagesToConnect.length === 0) return;
    setIsConnectingPage(true);
    try {
      let webhookWarning: string | null = null;
      // D6: a connect whose webhook verification failed returns the channel as
      // ERROR + webhookWarning. The returned status is the only success signal —
      // a warning toast must never be preceded by a false success toast.
      let actionRequired = false;
      for (const page of pagesToConnect) {
        const result = await connectMetaAsset({
          assetId: page.id,
          displayName: page.name,
          tempToken,
          platform: "facebook",
        });
        if (result.status !== "CONNECTED") actionRequired = true;
        if (result.webhookWarning) webhookWarning = result.webhookWarning;
      }
      const refreshed = await fetchChannels();
      if (!refreshed) {
        // The raw backend status sentence must not reach the merchant toast.
        console.error("[Meta connect] channel list refresh failed", { webhookWarning });
        throw new Error(t("channels.errors.refreshFailed"));
      }
      if (activeOAuth.reconnectChannelId) {
        queryClient.invalidateQueries({
          queryKey: channelQueryKeys.settings(activeOAuth.reconnectChannelId),
        });
      }
      sessionStorage.removeItem("easymod_oauth_channel_id");
      setActiveOAuth(null);
      setAvailablePages([]);
      setSelectedPageIds(new Set());
      setTempToken("");
      if (actionRequired) {
        // Merchant copy only; the backend webhookWarning sentence stays in logs.
        if (webhookWarning) console.warn("[Meta connect] webhook warning", { webhookWarning });
        toast.warning(t("channels.actionRequired"), { duration: 12000 });
      } else {
        toast.success(t("channels.connectSuccess"));
        if (webhookWarning) {
          setTimeout(() => toast.warning(t("channels.webhookWarning.unverified"), { duration: 12000 }), 500);
        }
      }
    } catch (err) {
      reportConnectError("connect-asset", err);
    } finally {
      setIsConnectingPage(false);
    }
  };

  const handleTestPipeline = async (channelId: string) => {
    setTestingId(channelId);
    try {
      const result = await pingMetaChannel(channelId);
      if (result.ping.ok) {
        toast.success(t("channels.test.ok", { ms: result.ping.latencyMs ?? "?" }), {
          duration: 8000,
        });
      } else {
        console.warn("[Meta connect] connection test failed", { error: result.ping.error });
        const reasonKey = `channels.test.failedReason.${result.ping.error}`;
        const detail = i18n.exists(reasonKey) ? t(reasonKey) : "";
        toast.error(
          detail
            ? `${t("channels.test.failed")} ${detail}.`
            : t("channels.test.failed"),
          { duration: 15000 },
        );
      }
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t("channels.test.error")));
    } finally {
      queryClient.invalidateQueries({ queryKey: channelQueryKeys.list() });
      queryClient.invalidateQueries({ queryKey: channelQueryKeys.settings(channelId) });
      setTestingId(null);
    }
  };

  const handleDisconnect = async (channel: MetaChannel) => {
    setDisconnectingId(channel.id);
    try {
      await disconnectMetaChannel(channel.id);
      toast.success(t("channels.disconnectedNamed", { name: channel.displayName }));
      await queryClient.invalidateQueries({ queryKey: channelQueryKeys.list() });
      queryClient.invalidateQueries({ queryKey: channelQueryKeys.settings(channel.id) });
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t("channels.errors.disconnectFailed")));
    } finally {
      setDisconnectingId(null);
      setConfirmDisconnect(null);
    }
  };

  const handleReconnect = async (channel: MetaChannel) => {
    if (oauthInProgressRef.current) {
      toast.error(
        t(
          "channels.errors.oauthInProgress",
          "একটি সংযোগ ইতিমধ্যে চলছে। আগের সংযোগ শেষ করুন।",
        ),
      );
      return;
    }
    oauthInProgressRef.current = true;
    const reconnectChannelId = channel.id;
    // Synchronous popup within user activation (see handleConnect).
    const popup = window.open("about:blank", "meta_oauth", OAUTH_POPUP_FEATURES);
    try {
      sessionStorage.removeItem(OAUTH_PENDING_KEY);
      const { redirectUrl, state } = await reconnectMetaChannel(channel.id);

      try {
        if (state) sessionStorage.setItem(OAUTH_NONCE_KEY, state);
      } catch {
        /* non-critical */
      }
      sessionStorage.setItem("easymod_oauth_channel_type", "facebook");
      sessionStorage.setItem("easymod_oauth_channel_id", reconnectChannelId);

      if (!popup) {
        // Same-tab reconnect return: marker + stored easymod_oauth_channel_id
        // carry the channel identity into the resume (see OAUTH_PENDING_KEY).
        sessionStorage.setItem(OAUTH_SAMETAB_MARKER_KEY, "1");
        window.location.assign(redirectUrl);
        return;
      }
      try {
        sessionStorage.removeItem(OAUTH_SAMETAB_MARKER_KEY);
      } catch { /* storage unavailable */ }
      oauthPopupRef.current = popup;
      if (popup.location) popup.location.href = redirectUrl;
      setActiveOAuth({ step: "connecting", reconnectChannelId });

      const bc = new BroadcastChannel("easymod_oauth");
      const cleanup = () => {
        window.removeEventListener("message", handler);
        bc.close();
        oauthListenerRef.current = null;
        oauthInProgressRef.current = false;
      };

      const processPayload = (data: OAuthMessagePayload) => {
        if (data?.type === "OAUTH_SUCCESS") {
          const expectedNonce = sessionStorage.getItem(OAUTH_NONCE_KEY);
          sessionStorage.removeItem(OAUTH_NONCE_KEY);
          if (!expectedNonce || data.state !== expectedNonce) {
            toast.error(
              t(
                "channels.errors.oauthStateMismatch",
                "OAuth validation failed — please try again",
              ),
            );
            sessionStorage.removeItem("easymod_oauth_channel_id");
            setActiveOAuth(null);
            cleanup();
            return;
          }

          if (typeof data.code !== "string" || typeof data.state !== "string") {
            toast.error(t("channels.errors.connectionFailed", "সংযোগ ব্যর্থ"));
            setActiveOAuth(null);
            cleanup();
            return;
          }

          handleMetaOAuthCallback(data.code, data.state)
            .then((result) => {
              applyOAuthCallbackResult(result, reconnectChannelId, channel.metaAssetId);
            })
            .catch((err) => {
              reportConnectError("OAuth callback", err);
              setActiveOAuth(null);
            });
        } else if (data?.type === "OAUTH_ERROR") {
          sessionStorage.removeItem(OAUTH_NONCE_KEY);
          sessionStorage.removeItem("easymod_oauth_channel_id");
          toast.error(
            data.error === "access_denied"
              ? t("oauthCallback.cancelled", "Facebook authorization was cancelled. No Page was connected.")
              : t("oauthCallback.providerError", "Facebook couldn't complete the authorization. Try once more; if it continues, contact support."),
          );
          setActiveOAuth(null);
        }
        cleanup();
      };

      const handler = (e: MessageEvent) => {
        if (e.origin !== window.location.origin) return;
        if (oauthPopupRef.current && e.source !== oauthPopupRef.current) return;
        processPayload(e.data);
      };
      bc.onmessage = (e) => processPayload(e.data);
      oauthListenerRef.current = handler;
      window.addEventListener("message", handler);
    } catch {
      popup?.close();
      sessionStorage.removeItem(OAUTH_NONCE_KEY);
      sessionStorage.removeItem("easymod_oauth_channel_id");
      oauthInProgressRef.current = false;
      toast.error(t("channels.errors.oauthInitFailed", "সংযোগ শুরু করা যায়নি"));
    }
  };

  const handleToggleConsent = async (channelId: string) => {
    if (expandedConsentChannelId === channelId) {
      setExpandedConsentChannelId(null);
      return;
    }
    setExpandedConsentChannelId(channelId);
    if (consentByChannelId[channelId]) return;
    setLoadingConsentId(channelId);
    try {
      const summary = await getMetaChannelConsentSummary(channelId);
      setConsentByChannelId((prev) => ({ ...prev, [channelId]: summary }));
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, t("channels.consent.loadFailed")));
      setExpandedConsentChannelId(null);
    } finally {
      setLoadingConsentId(null);
    }
  };

  return {
    channels,
    isLoading,
    loadError,
    fetchChannels,
    activeOAuth,
    availablePages,
    selectedPageIds,
    isConnectingPage,
    handleConnect,
    portfolioDiscoveryEnabled,
    historyPreviewEnabled,
    handleCancelOAuth,
    handleRetryOAuthAssetLookup,
    togglePageSelection,
    handleConnectPages,
    testingId,
    disconnectingId,
    confirmDisconnect,
    setConfirmDisconnect,
    handleTestPipeline,
    handleDisconnect,
    handleReconnect,
    consentByChannelId,
    expandedConsentChannelId,
    setExpandedConsentChannelId,
    loadingConsentId,
    handleToggleConsent,
    savingLabelId,
    handleSavePurposeLabel,
    permissionsExpanded,
    setPermissionsExpanded,
  };
}
