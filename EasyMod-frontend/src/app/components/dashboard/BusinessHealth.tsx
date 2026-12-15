/**
 * Business health (mission D8) — bounded, merchant-action-first tiles, each
 * with ONE authority behind it: stock exceptions from the D2 predicate
 * (shared with the Products page + nav badge), delivery exceptions from the
 * needs_action worklist bucket (shared with the Orders badge/list), and cash
 * in-transit/at-risk from the existing order-derived metrics — with the
 * "order status derived, not settled cash" note kept next to the figures.
 * Billing overdue is the one dominant warning of this content module (the
 * shell banner is retired): the QueueSignalChips billing chip shows the
 * delivered-charges fact, a different fact, so no duplication exists.
 * Clear or absent standing renders nothing; an unreadable standing renders a
 * neutral status — never a false overdue.
 * CI-17: the leads tile renders ONLY with a pilot-ON context (flag off or the
 * status read failed → the prop is absent, matching the original D8 doctrine).
 * Deliberately absent otherwise: any placeholder analytics (reports is
 * unreliable). Source failure renders the honest Unavailable state, never 0.
 */
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Boxes, Sparkles, Truck, Wallet } from "lucide-react";
import type { StockExceptions } from "@/api/types/dashboard";
import type { BillingStanding } from "@/api/domains/billingStanding";
import type { CashPosition } from "./types";

export interface LeadOpportunities {
  /** OPEN+ACTIONED from the overview authority; null = read failed (never 0). */
  count: number | null;
}

interface BusinessHealthProps {
  /** C2/D2 bounded scan; null = source failed (never 0). */
  stockExceptions: StockExceptions | null;
  /** needs_action bucket count from the shared worklist counts source. */
  deliveryExceptionCount: number | null;
  cashPosition: CashPosition | null;
  /** Tenant billing standing; null = unreadable (neutral), undefined = skip. */
  billingStanding?: BillingStanding | null;
  formatCount: (n: number) => string;
  formatCurrency: (n: number) => string;
  /**
   * CI-17 pilot gate: ABSENT (undefined/null) means the shop has no customer
   * intelligence context or the status read failed — then NO leads tile renders
   * (the D8 no-opportunities pin). Present = flag ON; count null = Unavailable.
   */
  leadOpportunities?: LeadOpportunities | null;
}

/** A capped/incomplete scan is a lower bound — render `N+`, never bare N. */
const stockFigure = (value: number, coverageComplete: boolean, formatCount: (n: number) => string) =>
  `${formatCount(value)}${coverageComplete ? "" : "+"}`;

function Tile({ icon: Icon, label, value, note, to, viewLabel }: {
  icon: typeof Boxes;
  label: string;
  value: string;
  note?: string;
  to: string;
  viewLabel: string;
}) {
  return (
    <Link
      to={to}
      className="flex min-h-28 flex-col items-start gap-1 rounded-xl border border-em-border border-l-4 bg-em-bg-app p-4 shadow-sm hover:border-em-violet-300 hover:bg-em-violet-50"
    >
      <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-em-violet-100 text-em-violet-700">
        <Icon className="h-5 w-5" aria-hidden="true" />
      </span>
      <span className="em-tabular text-xl font-semibold text-em-text-primary">{value}</span>
      <span className="text-sm font-medium text-em-text-primary">{label}</span>
      {note && <span className="text-xs text-em-text-secondary">{note}</span>}
      <span className="mt-auto text-xs font-semibold text-em-violet-700">{viewLabel}</span>
    </Link>
  );
}

export function BusinessHealth({ stockExceptions, deliveryExceptionCount, cashPosition, billingStanding, formatCount, formatCurrency, leadOpportunities }: BusinessHealthProps) {
  const { t } = useTranslation();
  const unavailable = t("dashboard.businessHealth.unavailable");
  const inTransit = cashPosition?.inTransit ?? null;
  const atRisk = cashPosition?.atRisk ?? null;

  return (
    <section className="mb-4 min-w-0 rounded-xl border border-em-border bg-em-bg-surface p-4" aria-labelledby="dashboard-business-health-heading">
      <div className="mb-3">
        <h2 id="dashboard-business-health-heading" className="text-lg font-semibold text-em-text-primary">
          {t("dashboard.businessHealth.title")}
        </h2>
      </div>
      {billingStanding === null && (
        <p
          role="status"
          data-testid="business-health-billing-unavailable"
          className="mb-3 rounded-lg border border-em-border bg-em-bg-app px-3 py-2 text-xs text-em-text-secondary"
        >
          {t("billingStanding.unavailable")}
        </p>
      )}
      {billingStanding?.overdue === true && (
        <div
          role="alert"
          data-testid="business-health-billing-overdue"
          className="mb-3 flex min-h-11 items-start gap-2 rounded-lg border border-em-warning-700/20 bg-em-warning-100 px-3 py-2 text-sm text-em-warning-700"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{t("billingStanding.overdueTitle")}</p>
            <p className="mt-0.5 text-xs">{t("billingStanding.overdueBody")}</p>
            {/* ONE destination, 44px touch target (guardrails §18). */}
            <Link to="/subscription" className="mt-1 inline-flex min-h-11 items-center font-semibold underline">
              {t("billingStanding.payCta")}
            </Link>
          </div>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Tile
          icon={Boxes}
          label={t("dashboard.businessHealth.stockExceptions")}
          value={stockExceptions === null ? unavailable : stockFigure(stockExceptions.exceptions, stockExceptions.coverageComplete, formatCount)}
          note={stockExceptions === null ? undefined : t("dashboard.businessHealth.outOfStock") + ": " + stockFigure(stockExceptions.outOfStock, stockExceptions.coverageComplete, formatCount) + " · " + t("dashboard.businessHealth.lowStock") + ": " + stockFigure(stockExceptions.lowStock, stockExceptions.coverageComplete, formatCount)}
          to="/products?stock=exceptions"
          viewLabel={t("dashboard.businessHealth.viewProducts")}
        />
        <Tile
          icon={Truck}
          label={t("dashboard.businessHealth.deliveryExceptions")}
          value={deliveryExceptionCount === null ? unavailable : formatCount(deliveryExceptionCount)}
          to="/orders?bucket=needs_action"
          viewLabel={t("dashboard.businessHealth.viewOrders")}
        />
        <Tile
          icon={Wallet}
          label={t("dashboard.businessHealth.cashInTransit")}
          value={inTransit === null ? unavailable : formatCurrency(inTransit.amount)}
          note={inTransit === null ? undefined : t("dashboard.pulse.cashPosition.ordersUnit", { count: inTransit.count })}
          to="/orders?bucket=in_transit"
          viewLabel={t("dashboard.businessHealth.viewOrders")}
        />
        {/* No verified at-risk bucket seed — the figure lands on the plain
            orders list (same destination as the overview cash card). */}
        <Tile
          icon={AlertTriangle}
          label={t("dashboard.businessHealth.cashAtRisk")}
          value={atRisk === null ? unavailable : formatCurrency(atRisk.amount)}
          note={atRisk === null ? undefined : t("dashboard.pulse.cashPosition.ordersUnit", { count: atRisk.count })}
          to="/orders"
          viewLabel={t("dashboard.businessHealth.viewOrders")}
        />
        {leadOpportunities && (
          <Tile
            icon={Sparkles}
            label={t("dashboard.businessHealth.leads")}
            value={leadOpportunities.count === null ? unavailable : formatCount(leadOpportunities.count)}
            note={t("dashboard.businessHealth.leadsHelp")}
            to="/customers?tab=opportunities"
            viewLabel={t("dashboard.businessHealth.viewCustomers")}
          />
        )}
      </div>
      <p role="note" className="mt-3 text-xs text-em-text-secondary">
        {t("dashboard.pulse.cashPosition.derivationNote")}
      </p>
    </section>
  );
}
