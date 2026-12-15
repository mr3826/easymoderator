/**
 * BusinessHealth (D8) state matrix: stock exceptions with out/low split and
 * lower-bound honesty, delivery exceptions from the needs_action authority,
 * cash in-transit/at-risk with the derivation note kept; every source failure
 * renders Unavailable — never 0, never a green placeholder. Without a pilot
 * context (D8/J9) no opportunities surface at all; with it, the CI-17 leads
 * tile appears (Unavailable on a failed read). Billing overdue is a CONTENT
 * signal owned by this module (shell banner retired); clear/absent renders
 * nothing, unavailable renders a neutral status — never a false overdue.
 */
import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { BusinessHealth } from "../BusinessHealth";
import type { StockExceptions } from "@/api/types/dashboard";
import type { BillingStanding } from "@/api/domains/billingStanding";
import type { CashPosition } from "../types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && typeof opts === "object") {
        const vals = Object.values(opts).filter((v) => v != null).join(" ");
        if (vals) return `${key} ${vals}`;
      }
      return key;
    },
  }),
}));

const stock = (overrides: Partial<StockExceptions> = {}): StockExceptions => ({
  outOfStock: 2, lowStock: 5, exceptions: 7, scanned: 40, cap: 1000, coverageComplete: true,
  generated_at: "2026-11-24T10:00:00.000Z", ...overrides,
});

const cash: CashPosition = {
  inTransit: { amount: 12500, count: 7 },
  atRisk: { amount: 3400, count: 2, windowDays: 30 },
};

const standing = (overrides: Partial<BillingStanding> = {}): BillingStanding => ({
  overdue: true, contractVersion: "1.0.0", dueDays: 7,
  payUrl: "https://app.easymoderator.com/subscription",
  claimId: "billing.overdue_policy", ...overrides,
});

const formatCount = (n: number) => String(n);
const formatCurrency = (n: number) => "BDT " + n.toFixed(0);

function renderHealth(props: Partial<Parameters<typeof BusinessHealth>[0]> = {}) {
  return render(
    <MemoryRouter>
      <BusinessHealth
        stockExceptions={stock()}
        deliveryExceptionCount={4}
        cashPosition={cash}
        formatCount={formatCount}
        formatCurrency={formatCurrency}
        {...props}
      />
    </MemoryRouter>,
  );
}

describe("BusinessHealth", () => {
  it("renders the section with real figures and the out/low split", () => {
    renderHealth();
    expect(screen.getByText("dashboard.businessHealth.title")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument(); // exceptions total
    expect(screen.getByText(/businessHealth\.outOfStock: 2/)).toBeInTheDocument();
    expect(screen.getByText(/businessHealth\.lowStock: 5/)).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument(); // delivery exceptions
    expect(screen.getByText("BDT 12500")).toBeInTheDocument();
    expect(screen.getByText("BDT 3400")).toBeInTheDocument();
  });

  it("links each signal to the exact server predicate destination", () => {
    renderHealth();
    expect(screen.getByRole("link", { name: /businessHealth.stockExceptions/ })).toHaveAttribute("href", "/products?stock=exceptions");
    expect(screen.getByRole("link", { name: /businessHealth.deliveryExceptions/ })).toHaveAttribute("href", "/orders?bucket=needs_action");
    expect(screen.getByRole("link", { name: /businessHealth.cashInTransit/ })).toHaveAttribute("href", "/orders?bucket=in_transit");
    // At-risk has no verified bucket seed — lands on the plain orders list.
    expect(screen.getByRole("link", { name: /businessHealth.cashAtRisk/ })).toHaveAttribute("href", "/orders");
  });

  it("renders lower bounds with + when the stock scan was incomplete", () => {
    renderHealth({ stockExceptions: stock({ coverageComplete: false }) });
    expect(screen.getByText("7+")).toBeInTheDocument();
    expect(screen.queryByText(/^7$/)).not.toBeInTheDocument();
  });

  it("source failures render Unavailable, never zero", () => {
    renderHealth({ stockExceptions: null, deliveryExceptionCount: null, cashPosition: null });
    expect(screen.getAllByText("dashboard.businessHealth.unavailable")).toHaveLength(4);
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("keeps the order-status-derived cash honesty note on the section", () => {
    renderHealth();
    expect(screen.getByText("dashboard.pulse.cashPosition.derivationNote")).toBeInTheDocument();
  });

  it("renders no billing or leads signal when standing is clear/absent and no pilot context (D8/J9)", () => {
    const clear = renderHealth({ billingStanding: standing({ overdue: false }) });
    expect(clear.container.querySelector('a[href="/subscription"]')).toBeNull();
    expect(screen.queryByTestId("business-health-billing-overdue")).toBeNull();
    expect(screen.queryByTestId("business-health-billing-unavailable")).toBeNull();
    const absent = renderHealth();
    expect(absent.container.querySelector('a[href="/subscription"]')).toBeNull();
    // Flag-off / status-fail (prop absent): NO leads tile at all.
    expect(screen.queryByText(/opportunit/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/leads/i)).not.toBeInTheDocument();
    expect(absent.container.querySelector('a[href="/customers?tab=opportunities"]')).toBeNull();
    expect(screen.queryByText(/analytic|revenue|score/i)).not.toBeInTheDocument();
  });

  it("renders one compact overdue alert strip with a single billing link", () => {
    renderHealth({ billingStanding: standing() });
    const strip = screen.getByTestId("business-health-billing-overdue");
    expect(strip).toHaveAttribute("role", "alert");
    expect(within(strip).getByText("billingStanding.overdueTitle")).toBeInTheDocument();
    expect(within(strip).getByText("billingStanding.overdueBody")).toBeInTheDocument();
    const links = strip.querySelectorAll('a[href="/subscription"]');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent("billingStanding.payCta");
    // 44px touch target (guardrails §18).
    expect(links[0].className).toContain("min-h-11");
  });

  it("renders a neutral status (never overdue) when standing is unavailable", () => {
    const { container } = renderHealth({ billingStanding: null });
    const note = screen.getByTestId("business-health-billing-unavailable");
    expect(note).toHaveAttribute("role", "status");
    expect(within(note).getByText("billingStanding.unavailable")).toBeInTheDocument();
    expect(screen.queryByTestId("business-health-billing-overdue")).toBeNull();
    expect(container.querySelector('a[href="/subscription"]')).toBeNull();
  });

  it("CI-17: a pilot-ON context adds the leads tile linked to the opportunity workspace", () => {
    renderHealth({ leadOpportunities: { count: 3 } });
    const tile = screen.getByRole("link", { name: /businessHealth.leads/ });
    expect(tile).toHaveAttribute("href", "/customers?tab=opportunities");
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("dashboard.businessHealth.leadsHelp")).toBeInTheDocument();
  });

  it("CI-17: a failed leads read renders Unavailable on the tile, never 0", () => {
    renderHealth({ leadOpportunities: { count: null } });
    expect(screen.getAllByText("dashboard.businessHealth.unavailable")).toHaveLength(1);
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("interpolates order counts via the raw numeric plural option", () => {
    renderHealth();
    expect(screen.getByText(/cashPosition.ordersUnit 7/)).toBeInTheDocument();
    expect(screen.getByText(/cashPosition.ordersUnit 2/)).toBeInTheDocument();
  });
});
