import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { MotionConfig, motion } from "motion/react";
import { apiClient } from "@/api";
import type { ShopAISettings } from "@/api/types/dashboard";
import { normalizeAiReplyMode } from "@/api/types/conversation";
import type { TelegramNotificationStatus } from "@/api/types/notification";
import { useBillingStanding } from "@/api/domains/billingStanding";
import { fadeUp } from "@/lib/motion";
import { authService } from "../lib/auth";
import AISettingsForm from "./AISettingsForm";
import EmergencyStopCard from "./channels/EmergencyStopCard";
import { useChannelSettingsSSE } from "./channels/useChannelSettingsSSE";
import { MODE_LABEL_KEYS } from "./channels/channelAutomation";
import { Claim } from "./claims/Claim";
import { ClaimProvider } from "./claims/ClaimProvider";
import { EmButton } from "./dashboard/EmButton";
import { PageHeader } from "./dashboard/PageHeader";
import { getErrorMessage } from "@shared/lib/http/errors";

const ANIMATE = import.meta.env.MODE !== "test";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

const PILL_CLASS =
  "em-tabular whitespace-nowrap rounded-full border border-em-border bg-em-bg-muted px-3 py-1 text-xs font-medium text-em-text-secondary";

/**
 * What the automation section may HONESTLY say about AI pause, from two
 * independent authorities (never a new one):
 *  - billing_ai_state: the subscription-status display predicate (blocked /
 *    active / unknown — unknown = no row or unreadable, where the worker's own
 *    guard fails OPEN, so a pause cannot be claimed);
 *  - the tenant billing-standing read: the only proof of VERIFIED overdue.
 * An overdue-specific sentence renders only when AI is blocked AND overdue is
 * verified; blocked without proof gets the accurate non-payment copy; unknown
 * renders neither "paused" nor "clear".
 */
export type AiBillingDisplay = "overdue" | "paused" | "unknown" | "none";

export function resolveAiBillingDisplay(
  state: ShopAISettings["billing_ai_state"],
  aiActive: ShopAISettings["billing_ai_active"],
  standing: { overdue?: boolean } | null | undefined,
): AiBillingDisplay {
  // Legacy payloads without the tri-state: a false boolean conflated blocked
  // with unknown, so it resolves to 'unknown', never a billing cause; a
  // payload with no billing info at all stays 'none' (nothing is claimed).
  const effective = state ?? (aiActive === undefined ? undefined : aiActive ? "active" : "unknown");
  if (effective === "unknown") return "unknown";
  if (effective !== "blocked") return "none";
  return standing?.overdue === true ? "overdue" : "paused";
}

/**
 * Business automation defaults (ADR-0013 §9).
 *
 * This is the business-scope editor: the business mode is the ceiling that
 * channels can only narrow. The reply-settings form is the existing
 * AISettingsForm, hosted with its fields and testids preserved. The
 * emergency-stop card (channels/EmergencyStopCard) is mounted below so the
 * business scope exposes the same bypass-proof stop as the channels overview.
 *
 * Slim page title (header-removal contract C1): title + breadcrumb + the two
 * contextual pills that read back the server-confirmed mode/confidence. No
 * signal badge, no explanatory summary and no header CTA — the merchant edits
 * inside the work area, where Save already lives.
 */
export default function BusinessAutomationDefaults() {
  const { t } = useTranslation();
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aiSettings, setAiSettings] = useState<ShopAISettings | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<TelegramNotificationStatus | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortControllerRef.current = new AbortController();
    try {
      setIsLoading(true);
      setLoadError(null);
      const [aiData, telegramData] = await Promise.all([
        apiClient.getShopAISettings(),
        apiClient.getTelegramNotificationStatus().catch(() => null),
      ]);
      if (!abortControllerRef.current?.signal.aborted) {
        setAiSettings(aiData);
        setTelegramStatus(telegramData);
      }
    } catch (error: any) {
      if (!abortControllerRef.current?.signal.aborted) {
        setLoadError(getErrorMessage(error, t("manageShop.automation.errorLoad")));
      }
    } finally {
      if (!abortControllerRef.current?.signal.aborted) {
        setIsLoading(false);
      }
    }
    // Mount-once: `t` is a stable translator and re-running on language change
    // would refetch settings the merchant may be editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [load]);

  // Adopt the persisted settings so the header pills never describe a mode the
  // server has already replaced. The form keeps its own copy (and owns the
  // cache invalidation, B1). Task 5 (B3): the PUT echo is not the persisted
  // truth — it carries no billing fields — so after a successful write the
  // page RE-READS GET /shop/ai-settings and adopts the server copy. If the
  // re-read fails, keep the echo-adopted state: a refresh failure must never
  // turn a successful write into a visible failure. Either way, preserve the
  // last-known billing_ai_active/billing_ai_state when the adopted payload
  // lacks them, so the AI-status notice never flips to a guessed state.
  const handleSaveAISettings = async (data: ShopAISettings) => {
    const echo = await apiClient.updateShopAISettings(data);
    let persisted: ShopAISettings = echo && Object.keys(echo).length > 0 ? echo : data;
    try {
      const serverCopy = await apiClient.getShopAISettings();
      if (serverCopy && Object.keys(serverCopy).length > 0) persisted = serverCopy;
    } catch {
      // Re-read failed — the echo fallback above already reflects the write.
    }
    if (!abortControllerRef.current?.signal.aborted) {
      setAiSettings({
        ...persisted,
        billing_ai_active: persisted.billing_ai_active ?? aiSettings?.billing_ai_active,
        billing_ai_state: persisted.billing_ai_state ?? aiSettings?.billing_ai_state,
      });
    }
    return persisted;
  };

  // Task 6 (B2) — single stop-state source, card→page half. Chosen design:
  // the card's optional onChanged callback triggers a SILENT re-read of the
  // page's local copy (the page already owns the guarded GET). This keeps one
  // authority per consumer instead of re-plumbing the whole page onto a
  // react-query observer: load()/handleSaveAISettings keep their abort-guarded
  // local state, the card keeps its invalidation, and the SSE hook above covers
  // every query-backed reader. Deliberately NOT load(): flipping isLoading
  // would unmount the editor and clobber the merchant's in-flight draft. A
  // failed reconcile is best-effort: the card's own success toast already
  // reflects the write, and the server remains the authority on next save.
  const reconcileAISettings = useCallback(async () => {
    try {
      const serverCopy = await apiClient.getShopAISettings();
      if (!serverCopy || Object.keys(serverCopy).length === 0) return;
      if (abortControllerRef.current?.signal.aborted) return;
      setAiSettings((prev) => ({
        ...serverCopy,
        billing_ai_active: serverCopy.billing_ai_active ?? prev?.billing_ai_active,
        billing_ai_state: serverCopy.billing_ai_state ?? prev?.billing_ai_state,
      }));
    } catch {
      // Best-effort — see comment above.
    }
  }, []);

  // Task 6 (B2) + review (Important-1): shop-scoped SSE events keep every
  // react-query reader live; onShopCeilingChanged additionally reconciles the
  // page's LOCAL copy on emergency_stop_changed / ai_reply_mode_changed, so a
  // stop engaged on ANOTHER tab re-disables this editor without a card click
  // and without waiting for a save to 409.
  useChannelSettingsSSE({ onShopCeilingChanged: reconcileAISettings });

  // Write controls are OWNER-only (ADR-0013 §9, matches the server's
  // requireOwner). The server stays the authority; this is UX only.
  const isOwner = authService.getCurrentShop()?.role?.toLowerCase() === "owner";
  // While the emergency stop is active the backend locks automation to MANUAL
  // and rejects AUTO writes (409 EMERGENCY_STOP_ACTIVE), so the editor is
  // disabled until the owner resumes it from the card below.
  const emergencyStopActive = aiSettings?.emergency_stop?.active === true;
  // Two-source honest display (see resolveAiBillingDisplay): the subscription
  // predicate decides WHETHER AI is blocked; the billing-standing read is the
  // only thing that can name OVERDUE as the cause.
  const standingQuery = useBillingStanding();
  const aiBillingDisplay = resolveAiBillingDisplay(
    aiSettings?.billing_ai_state,
    aiSettings?.billing_ai_active,
    standingQuery.isError ? null : standingQuery.data,
  );
  const billingPaused = aiBillingDisplay === "overdue" || aiBillingDisplay === "paused";
  const mode = normalizeAiReplyMode(aiSettings?.automation_mode);
  const ready = !isLoading && !loadError && aiSettings !== null;

  return (
    <MotionConfig reducedMotion="user">
      <div className="em-automation min-h-full p-4 md:p-6">
        <div className="mx-auto w-full max-w-[1440px] space-y-6">
          <motion.div variants={fadeUp} initial={ANIMATE ? "hidden" : false} animate="visible">
            {/* Slim title + deep-context breadcrumb + server-confirmed
                contextual pills (C1). */}
            <PageHeader
              title={t("manageShop.automation.title")}
              breadcrumb={[
                { label: t("manageShop.channels.title"), to: "/manage-shop/channels" },
                { label: t("manageShop.automation.title") },
              ]}
              meta={ready ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className={PILL_CLASS}>
                    {t("manageShop.automation.modePillLabel")}: {t(MODE_LABEL_KEYS[mode])}
                  </span>
                  <span className={PILL_CLASS}>
                    {t("manageShop.automation.confidencePillLabel")}: {aiSettings?.confidence_threshold ?? 0}%
                  </span>
                </div>
              ) : undefined}
            />
          </motion.div>

          <ClaimProvider surface="subscription">
            <div className="space-y-6">
              <section
                data-testid="automation-billing-standing"
                data-paused={billingPaused ? "true" : "false"}
                aria-labelledby="automation-billing-title"
                className={`rounded-xl border p-4 text-sm ${billingPaused
                  ? "border-em-warning-700/30 bg-em-warning-100 text-em-warning-700"
                  : "border-em-sunlight-600/30 bg-em-sunlight-100 text-em-text-primary"}`}
              >
                <h2 id="automation-billing-title" className="text-sm font-semibold">
                  {t("manageShop.automation.billingStandingTitle")}
                </h2>
                {aiBillingDisplay === "overdue" && (
                  <p role="alert" data-testid="automation-billing-paused" data-overdue="true" className="mt-1">
                    {t("manageShop.automation.billingPausedNotice")}
                  </p>
                )}
                {aiBillingDisplay === "paused" && (
                  <p role="alert" data-testid="automation-billing-paused" data-overdue="false" className="mt-1">
                    {t("manageShop.automation.aiPausedNotice")}
                  </p>
                )}
                {aiBillingDisplay === "unknown" && (
                  <p role="status" data-testid="automation-billing-unknown" className="mt-1">
                    {t("manageShop.automation.billingStatusUnknown")}
                  </p>
                )}
                <p className="mt-1">
                  <Claim id="billing.overdue_policy" surface="subscription" />
                </p>
                <Link
                  to="/subscription"
                  className={`mt-1 inline-flex min-h-11 items-center font-semibold text-em-violet-700 hover:underline ${FOCUS_RING}`}
                >
                  {t("manageShop.automation.billingManage")}
                </Link>
              </section>

              <section
                aria-labelledby="automation-capability-title"
                className="rounded-xl border border-em-border bg-em-violet-50 p-4"
              >
                <h2 id="automation-capability-title" className="text-sm font-semibold text-em-text-primary">
                  {t("manageShop.automation.capabilityTitle")}
                </h2>
                <ul className="mt-1 space-y-1 text-sm text-em-text-secondary">
                  <li><Claim id="ai.draft_reply" surface="subscription" /></li>
                  <li><Claim id="ai.auto_reply" surface="subscription" /></li>
                </ul>
              </section>

              {isLoading && (
                <div role="status" className="space-y-3">
                  <span className="sr-only">{t("manageShop.automation.loading")}</span>
                  <div className="h-28 animate-pulse rounded-xl border border-em-border bg-em-bg-surface" />
                  <div className="h-64 animate-pulse rounded-xl border border-em-border bg-em-bg-surface" />
                </div>
              )}

              {!isLoading && loadError && (
                <div
                  role="alert"
                  className="rounded-xl border border-em-danger-700/20 bg-em-danger-100 p-4 text-sm text-em-danger-700"
                >
                  <p>{loadError}</p>
                  <EmButton variant="secondary" onClick={load} className="mt-3">
                    {t("manageShop.automation.retryLoad")}
                  </EmButton>
                </div>
              )}

              {ready && (
                <>
                  {emergencyStopActive && (
                    <div
                      role="status"
                      data-testid="automation-emergency-stop-notice"
                      className="rounded-xl border border-em-danger-700/20 bg-em-danger-100 p-4 text-sm text-em-danger-700"
                    >
                      {t("manageShop.automation.emergencyStopNotice")}
                    </div>
                  )}

                  {!isOwner && (
                    <div className="rounded-xl border border-em-border bg-em-bg-surface p-4 text-sm text-em-text-secondary">
                      {t("manageShop.automation.ownerOnly")}
                    </div>
                  )}

                  <div className="rounded-xl border border-em-border bg-em-bg-surface p-4 md:p-6">
                    <fieldset
                      data-testid="automation-settings-fieldset"
                      disabled={!isOwner || emergencyStopActive}
                      className="min-w-0 border-0 p-0 disabled:opacity-70"
                    >
                      <legend className="sr-only">{t("manageShop.aiSettings.title")}</legend>
                      <AISettingsForm
                        initialData={aiSettings}
                        onSave={handleSaveAISettings}
                        telegramStatus={telegramStatus}
                      />
                    </fieldset>
                  </div>
                </>
              )}

              {/* Business-wide emergency stop (ADR-0013 §6) — same card as the
                  channels overview. Task 6 (B2): onChanged keeps the page's
                  local stop copy in sync the moment a stop/resume settles. */}
              <div data-testid="emergency-stop-slot">
                <EmergencyStopCard onChanged={reconcileAISettings} />
              </div>
            </div>
          </ClaimProvider>
        </div>
      </div>
    </MotionConfig>
  );
}
