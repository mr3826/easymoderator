import "@testing-library/jest-dom";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STOREFRONT_ENTITLEMENT_TTL_MS,
  useStorefrontEntitlement,
} from "./useStorefrontEntitlement";

const mocks = vi.hoisted(() => ({
  getShopAddons: vi.fn(),
  shopId: "shop-entitlement-refresh",
}));

vi.mock("@/api/domains/addons", () => ({ getShopAddons: mocks.getShopAddons }));
vi.mock("@/features/auth/AuthProvider", () => ({
  useOptionalAuth: () => (mocks.shopId ? { currentShop: { id: mocks.shopId } } : null),
}));

function EntitlementProbe() {
  const enabled = useStorefrontEntitlement();
  return <output data-testid="entitlement">{enabled ? "enabled" : "disabled"}</output>;
}

describe("useStorefrontEntitlement", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getShopAddons.mockReset();
    mocks.shopId = "shop-entitlement-refresh";
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("deduplicates readers and refreshes the same mounted shop after the TTL", async () => {
    mocks.getShopAddons
      .mockResolvedValueOnce({ addons: [{ code: "STOREFRONT", enabled: true }] })
      .mockResolvedValueOnce({ addons: [{ code: "STOREFRONT", enabled: false }] });

    render(<><EntitlementProbe /><EntitlementProbe /></>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getAllByText("enabled")).toHaveLength(2);
    expect(mocks.getShopAddons).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(STOREFRONT_ENTITLEMENT_TTL_MS);

    expect(screen.getAllByText("disabled")).toHaveLength(2);
    expect(mocks.getShopAddons).toHaveBeenCalledTimes(2);
  });
});
