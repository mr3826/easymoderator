import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { getOpportunitySummary, getProductDemand } from "@/api/domains/customer-intelligence";
import type { OpportunitySummary, ProductDemand } from "@/api/types/customer-intelligence";
import { EmButton } from "../dashboard/EmButton";
import OpportunitySummaryPanel from "./OpportunitySummaryPanel";
import ProductDemandTable from "./ProductDemandTable";

export const INSIGHT_WINDOWS = [7, 30, 90, 180] as const;
type Async<T> = { state: "loading" | "ready" | "error"; data: T | null };

/**
 * CI-02/13/14 — the analytics home for Customer Intelligence. One shared
 * window selector drives both panels; every figure keeps its definition and
 * coverage truth next to it (no client-side redefinition, no revenue claim).
 */
export default function InsightsTab() {
  const { t } = useTranslation();
  const [days, setDays] = useState<number>(30);
  const [summary, setSummary] = useState<Async<OpportunitySummary>>({ state: "loading", data: null });
  const [demand, setDemand] = useState<Async<ProductDemand>>({ state: "loading", data: null });
  const summaryRef = useRef(0);
  const demandRef = useRef(0);

  const load = useCallback(async () => {
    const sReq = ++summaryRef.current;
    const dReq = ++demandRef.current;
    setSummary({ state: "loading", data: null });
    setDemand({ state: "loading", data: null });
    const [sRes, dRes] = await Promise.allSettled([
      getOpportunitySummary(days),
      getProductDemand({ days }),
    ]);
    if (sReq === summaryRef.current) {
      setSummary(sRes.status === "fulfilled" ? { state: "ready", data: sRes.value } : { state: "error", data: null });
    }
    if (dReq === demandRef.current) {
      setDemand(dRes.status === "fulfilled" ? { state: "ready", data: dRes.value } : { state: "error", data: null });
    }
  }, [days]);

  useEffect(() => {
    void load();
    return () => { summaryRef.current += 1; demandRef.current += 1; };
  }, [load]);

  return (
    <div className="space-y-4" data-testid="customer-insights">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-em-text-secondary">{t("customer360.summary.window")}</span>
        <div className="inline-flex rounded-xl border border-em-border bg-em-bg-surface p-1" role="group" aria-label={t("customer360.summary.window")}>
          {INSIGHT_WINDOWS.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setDays(value)}
              aria-pressed={days === value}
              data-testid={`insights-window-${value}`}
              className={`px-3 py-2 rounded-lg text-sm font-medium ${days === value ? "bg-em-violet-600 text-white" : "text-em-text-primary hover:bg-em-bg-muted"}`}
            >
              {t("customer360.summary.days", { count: value })}
            </button>
          ))}
        </div>
        <EmButton variant="secondary" onClick={() => void load()} className="ml-auto">
          {t("customer360.summary.refresh", { defaultValue: "Refresh" })}
        </EmButton>
      </div>

      {summary.state === "loading" && demand.state === "loading" && (
        <div role="status" className="rounded-2xl border border-em-border bg-em-bg-surface p-10 text-center">
          <Loader2 className="mx-auto mb-3 h-8 w-8 animate-spin text-em-violet-700" />
          <p className="text-em-text-secondary">{t("customer360.loading")}</p>
        </div>
      )}
      {summary.state === "error" && demand.state === "error" ? (
        <div role="alert" className="rounded-2xl border border-em-danger-700/20 bg-em-bg-surface p-8 text-center">
          <p className="mb-3 font-medium text-em-danger-700">{t("customer360.loadFailed")}</p>
          <EmButton variant="secondary" onClick={() => void load()}>{t("customer360.retry")}</EmButton>
        </div>
      ) : (
        <>
          <OpportunitySummaryPanel days={days} state={summary.state} data={summary.data} />
          <ProductDemandTable state={demand.state} data={demand.data} />
        </>
      )}
    </div>
  );
}
