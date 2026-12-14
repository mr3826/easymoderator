import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import type { OpportunitySummary } from "@/api/types/customer-intelligence";
import { formatCount } from "./customerDisplay";

function Value({ children }: { children: React.ReactNode }) {
  return <p className="mt-1 text-xl font-semibold tabular-nums text-em-text-primary">{children}</p>;
}

function Card({ label, definition, children }: { label: string; definition?: string; children: React.ReactNode }) {
  return (
    <article className="rounded-xl border border-em-border bg-em-bg-surface p-3" title={definition}>
      <p className="text-xs text-em-text-secondary">{label}</p>
      {children}
      {definition && <p className="mt-1 text-xs text-em-text-secondary">{definition}</p>}
    </article>
  );
}

/**
 * CI-02 — the lead→delivery funnel over resolved opportunities, plus the
 * delivery outcomes of the DEDUPED converted orders. Conversion rate is
 * resolved-only and null renders "Unavailable" (never 0). complete:false
 * makes every truncated count a visible N+ lower bound. No revenue claim.
 */
export default function OpportunitySummaryPanel({
  days, state, data,
}: {
  days: number;
  state: "loading" | "ready" | "error";
  data: OpportunitySummary | null;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n?.language ?? "en";

  if (state === "loading") {
    return (
      <section className="rounded-2xl border border-em-border bg-em-bg-surface p-6" aria-busy="true">
        <Loader2 className="h-6 w-6 animate-spin text-em-violet-700" />
      </section>
    );
  }
  if (state === "error" || !data) {
    return (
      <section role="alert" className="rounded-2xl border border-em-danger-700/20 bg-em-bg-surface p-6 text-sm font-medium text-em-danger-700">
        {t("customer360.summary.unavailable")}
      </section>
    );
  }

  const { by_status: byStatus, converted_outcomes: outcomes } = data;
  const resolved = byStatus.CONVERTED + byStatus.DISMISSED + byStatus.EXPIRED;
  // M2: the scan cap truncates the funnel itself (newest-first), so EVERY
  // figure — not only outcomes — becomes a visible lower bound.
  const truncated = data.truncated === true;
  const bounded = truncated || !outcomes.complete;
  const plus = (n: number) => `${formatCount(n, language)}${bounded && n > 0 ? '+' : ''}`;
  const outcomePlus = (n: number) => `${formatCount(n, language)}${!outcomes.complete && n > 0 ? '+' : ''}`;
  const dismissEntries = Object.entries(data.dismissed_by_reason ?? {});

  return (
    <section aria-labelledby="opportunity-summary-heading" data-testid="opportunity-summary">
      <h3 id="opportunity-summary-heading" className="mb-3 text-base font-semibold text-em-text-primary">
        {t("customer360.summary.title", { days: formatCount(days, language) })}
      </h3>
      {truncated && (
        <p className="mb-3 text-xs text-em-warning-700" role="note" data-testid="summary-scan-truncated">
          {t("customer360.summary.scanTruncated", { cap: formatCount(20000, language) })}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        <Card label={t("customer360.summary.detected")} definition={t("customer360.summary.detectedHelp")}>
          <Value>{plus(data.detected)}</Value>
        </Card>
        <Card label={t("customer360.summary.conversionRate")} definition={t("customer360.summary.conversionRateHelp")}>
          <Value>
            {data.conversion_rate === null
              ? t("customer360.summary.unavailableRate")
              : `${formatCount(Math.round(data.conversion_rate * 1000) / 10, language)}%`}
          </Value>
          {data.conversion_rate !== null && (
            <p className="text-xs text-em-text-secondary">{t("customer360.summary.resolvedOf", {
              converted: formatCount(byStatus.CONVERTED, language),
              resolved: formatCount(resolved, language),
            })}</p>
          )}
        </Card>
        <Card label={t("customer360.summary.medianToAction")} definition={t("customer360.summary.medianToActionHelp")}>
          <Value>
            {data.median_minutes_to_action === null
              ? t("customer360.summary.unavailableRate")
              : `${formatCount(data.median_minutes_to_action, language)} ${t("customer360.summary.minutes")}`}
          </Value>
        </Card>
        <Card label={t("customer360.summary.medianToOrder")} definition={t("customer360.summary.medianToOrderHelp")}>
          <Value>
            {data.median_minutes_to_order === null
              ? t("customer360.summary.unavailableRate")
              : `${formatCount(data.median_minutes_to_order, language)} ${t("customer360.summary.minutes")}`}
          </Value>
        </Card>
      </div>

      <h4 className="mt-4 mb-2 text-sm font-semibold text-em-text-primary">{t("customer360.summary.funnel")}</h4>
      <ul className="flex flex-wrap gap-2 text-sm" aria-label={t("customer360.summary.funnel")}>
        {(["OPEN", "ACTIONED", "CONVERTED", "DISMISSED", "EXPIRED"] as const).map((status) => (
          <li key={status} data-testid={`summary-funnel-${status}`} className="rounded-lg border border-em-border bg-em-bg-muted px-3 py-2 tabular-nums">
            <span className="text-em-text-secondary">{t(`customer360.filters.statuses.${status}`)}: </span>
            <span className="font-medium text-em-text-primary">{plus(byStatus[status])}</span>
          </li>
        ))}
      </ul>

      <h4 className="mt-4 mb-2 text-sm font-semibold text-em-text-primary">
        {t("customer360.summary.outcomes")}{" "}
        <span className="font-normal text-em-text-secondary">
          ({t("customer360.summary.outcomesScope", {
            scanned: formatCount(outcomes.orders_scanned, language),
          })})
        </span>
      </h4>
      {bounded && (
        <p className="mb-2 text-xs text-em-warning-700" role="note" data-testid="summary-outcomes-truncated">
          {t("customer360.summary.outcomesTruncated", {
            scanned: formatCount(outcomes.orders_scanned, language),
          })}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Card label={t("customer360.summary.delivered")} definition={t("customer360.summary.deliveredHelp")}>
          <Value>{outcomePlus(outcomes.delivered)}</Value>
        </Card>
        <Card label={t("customer360.summary.returned")} definition={t("customer360.summary.returnedHelp")}>
          <Value>{outcomePlus(outcomes.returned)}</Value>
        </Card>
        <Card label={t("customer360.summary.cancelled")} definition={t("customer360.summary.cancelledHelp")}>
          <Value>{outcomePlus(outcomes.cancelled)}</Value>
        </Card>
        <Card label={t("customer360.summary.inProgress")} definition={t("customer360.summary.inProgressHelp")}>
          <Value>{outcomePlus(outcomes.in_progress)}</Value>
        </Card>
      </div>
      <p className="mt-2 text-xs text-em-text-secondary">{t("customer360.summary.noRevenue")}</p>

      {dismissEntries.length > 0 && (
        <>
          <h4 className="mt-4 mb-2 text-sm font-semibold text-em-text-primary">{t("customer360.summary.dismissedBy")}</h4>
          <ul className="flex flex-wrap gap-2 text-sm" aria-label={t("customer360.summary.dismissedBy")}>
            {dismissEntries.map(([reason, count]) => (
              <li key={reason} className="rounded-lg border border-em-border bg-em-bg-muted px-3 py-2 tabular-nums" data-testid={`dismiss-reason-${reason}`}>
                <span className="text-em-text-secondary">{t(`customer360.resolutionReasons.${reason}`, { defaultValue: reason })}: </span>
                <span className="font-medium text-em-text-primary">{formatCount(count, language)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
