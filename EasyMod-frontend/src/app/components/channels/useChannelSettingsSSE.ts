/**
 * useChannelSettingsSSE — scoped invalidation for the channel surfaces
 * (API_CONTRACT §8). The backend emits shop-scoped `channel_settings_changed`,
 * `emergency_stop_changed` and `ai_reply_mode_changed` (business-ceiling
 * changes, shop.service); the channel pages re-read the affected react-query
 * keys instead of polling. The inbox keeps its own `ai_reply_mode_changed`
 * handler (useInboxSSE) — the sets are disjoint by key, not by listener.
 */
import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createSSEClient } from "@/api/sse-client";
import { authService } from "@/app/lib/auth";

export interface ChannelSettingsSSEOptions {
  /**
   * Task 6 review (Important-1): consumers that hold a LOCAL (non-react-query)
   * copy of the shop ceiling — BusinessAutomationDefaults' page state — need
   * the same live trigger the cache readers get. Fired after the standard
   * invalidations on both shop-ceiling events (emergency_stop_changed,
   * ai_reply_mode_changed); never on the channel-scoped event.
   */
  onShopCeilingChanged?: () => void;
}

export function useChannelSettingsSSE(options: ChannelSettingsSSEOptions = {}): void {
  const queryClient = useQueryClient();
  const shopId = authService.getCurrentShopId?.() ?? null;
  // Kept in a ref so a caller-owned inline callback never re-runs the effect
  // (and never reconnects the EventSource).
  const onShopCeilingChangedRef = useRef(options.onShopCeilingChanged);
  useEffect(() => {
    onShopCeilingChangedRef.current = options.onShopCeilingChanged;
  }, [options.onShopCeilingChanged]);

  useEffect(() => {
    // EventSource is absent in SSR/unit environments; invalidation is a
    // progressive enhancement over the initial fetch.
    if (!shopId || typeof EventSource === "undefined") return;

    const client = createSSEClient({ shopId });
    client.on<{ channel_id?: string }>("channel_settings_changed", (data) => {
      void queryClient.invalidateQueries({ queryKey: ["channels"] });
      if (data?.channel_id) {
        void queryClient.invalidateQueries({
          queryKey: ["channel-settings", data.channel_id],
        });
      }
      void queryClient.invalidateQueries({ queryKey: ["conversations"] });
    });
    const invalidateShopCeilingReaders = () => {
      void queryClient.invalidateQueries({ queryKey: ["shop-ai-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["channels"] });
      void queryClient.invalidateQueries({ queryKey: ["channel-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["conversations"] });
      onShopCeilingChangedRef.current?.();
    };
    client.on("emergency_stop_changed", invalidateShopCeilingReaders);
    // Business-ceiling change (shop.service emits this on the automation-mode
    // PUT): same shop-scoped reader set as the stop, so an external change
    // reaches the summary card / list / detail / inbox without waiting out the
    // 5-min staleTime.
    client.on("ai_reply_mode_changed", invalidateShopCeilingReaders);
    client.connect();
    return () => client.disconnect();
  }, [shopId, queryClient]);
}