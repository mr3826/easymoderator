import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import type { ProductDemand, ProductDemandLine } from "@/api/types/customer-intelligence";
import { formatCount } from "./customerDisplay";

/**
 * CI-13 — product/variant demand with THREE SEPARATE denominators. Columns
 * are never summed into one score; each carries the server definition, and
 * coverage truncation is stated, not hidden. Variants exist only where an id
 * was recorded. No revenue claim anywhere in this table.
 */
export default function ProductDemandTable({
  state, data,
}: {
  state: "loading" | "ready" | "error";
  data: ProductDemand | null;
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
        {t("customer360.demand.unavailable")}
      </section>
    );
  }

  const bounded = !data.coverage.complete;
  const def = (key: string) => data.definitions?.[key] ?? t(`customer360.demand.definitions.${key}`, { defaultValue: "" });
  const num = (n: number) => `${formatCount(n, language)}${bounded ? "+" : ""}`;

  const columns: Array<{ key: keyof ProductDemandLine; label: string; help: string }> = [
    { key: "inquiry_opportunities", label: t("customer360.demand.inquiries"), help: def("inquiry_opportunities") },
    { key: "inquiry_units", label: t("customer360.demand.inquiryUnits"), help: def("inquiry_units") },
    { key: "view_events", label: t("customer360.demand.views"), help: def("view_events") },
    { key: "cart_events", label: t("customer360.demand.carts"), help: def("cart_events") },
    { key: "ordered_units", label: t("customer360.demand.orderedUnits"), help: def("ordered_units") },
    { key: "delivered_units", label: t("customer360.demand.deliveredUnits"), help: def("delivered_units") },
  ];

  return (
    <section aria-labelledby="product-demand-heading" data-testid="product-demand">
      <h3 id="product-demand-heading" className="mb-1 text-base font-semibold text-em-text-primary">
        {t("customer360.demand.title")}
      </h3>
      <p className="mb-3 text-xs text-em-text-secondary">{t("customer360.demand.separate")}</p>

      {data.top.length === 0 ? (
        <div className="rounded-2xl border border-em-border bg-em-bg-surface p-8 text-center text-sm text-em-text-secondary">
          {t("customer360.demand.empty")}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-em-border bg-em-bg-surface">
          <table className="w-full min-w-[46rem]" data-testid="demand-table">
            <thead className="border-b border-em-border bg-em-bg-muted">
              <tr>
                <th scope="col" className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-em-text-secondary">
                  {t("customer360.demand.product")}
                </th>
                {columns.map((column) => (
                  <th
                    key={String(column.key)}
                    scope="col"
                    className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-em-text-secondary"
                    title={column.help}
                  >
                    {column.label}
                  </th>
                ))}
                <th scope="col" className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-em-text-secondary" title={def("variant_breakdown")}>
                  {t("customer360.demand.variants")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-em-border">
              {data.top.map((line) => (
                <tr key={line.product_id} data-testid={`demand-row-${line.product_id}`}>
                  <td className="px-4 py-3 text-sm">
                    <span className="font-medium text-em-text-primary">{line.product_name ?? t("customer360.demand.deletedProduct")}</span>
                    {line.product_missing && (
                      <span className="ml-2 px-2 py-0.5 rounded-full text-xs bg-em-bg-muted text-em-text-secondary" title={t("customer360.demand.deletedHelp")}>
                        {t("customer360.demand.deleted")}
                      </span>
                    )}
                  </td>
                  {columns.map((column) => (
                    <td key={String(column.key)} className="px-4 py-3 text-right text-sm tabular-nums text-em-text-primary" title={column.help}>
                      {num(Number(line[column.key] ?? 0))}
                    </td>
                  ))}
                  <td className="px-4 py-3 text-xs text-em-text-secondary">
                    {line.variants.length === 0
                      ? t("customer360.demand.noVariants")
                      : line.variants.map((v) => `${v.variant_id.slice(0, 8)} · ${t("customer360.demand.variantOrders", { count: v.ordered_units, n: formatCount(v.ordered_units, language) })}`).join(" / ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-3 text-xs text-em-text-secondary" data-testid="demand-variant-questions">
        {t("customer360.demand.variantQuestions", { count: data.variant_questions.opportunities, n: formatCount(data.variant_questions.opportunities, language) })}
        {" "}{data.variant_questions.linked_to_products === false && t("customer360.demand.variantQuestionsUnlinked")}
      </p>
      <p className="mt-1 text-xs text-em-text-secondary" data-testid="demand-coverage">
        {t("customer360.demand.coverage", {
          opportunities: formatCount(data.coverage.opportunities.scanned, language),
          events: formatCount(data.coverage.funnel_events.scanned, language),
          orders: formatCount(data.coverage.orders.scanned, language),
        })}
        {!data.coverage.complete && ` ${t("customer360.demand.coveragePartial")}`}
      </p>
      <p className="mt-1 text-xs text-em-text-secondary">{t("customer360.demand.noRevenue")}</p>
    </section>
  );
}
