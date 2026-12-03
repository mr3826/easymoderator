import type { TFunction } from "i18next";

/**
 * Merchant-facing source labels for order.channel (Commerce OS Stage H).
 * Only values the system actually writes get a friendly label — an unknown
 * channel renders as-is rather than inventing a source.
 */
export function orderChannelLabel(channel: string | null | undefined, t: TFunction): string {
  const value = String(channel || "").trim();
  if (!value) return t("orders.channelUnknown");
  if (value === "storefront") return t("orders.channelStorefront");
  return value;
}
