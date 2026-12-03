import { describe, expect, it } from "vitest";
import { orderChannelLabel } from "./orderChannelLabel";

const t = ((key: string) => ({ "orders.channelUnknown": "unknown", "orders.channelStorefront": "Shopping link" } as Record<string, string>)[key] ?? key) as never;

describe("orderChannelLabel", () => {
  it("names the verified storefront source", () => {
    expect(orderChannelLabel("storefront", t)).toBe("Shopping link");
  });

  it("keeps known channels and unknown values honest", () => {
    expect(orderChannelLabel("manual", t)).toBe("manual");
    expect(orderChannelLabel("messenger", t)).toBe("messenger");
    expect(orderChannelLabel("", t)).toBe("unknown");
    expect(orderChannelLabel(null, t)).toBe("unknown");
  });
});
