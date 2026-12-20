/**
 * Task 5 (B3): useChannelSettingsSSE must treat `ai_reply_mode_changed` (the
 * backend emits it whenever the business ceiling changes) like
 * `emergency_stop_changed`: every shop-scoped reader of the AI ceiling —
 * summary card, channels list, per-channel settings, inbox — is invalidated.
 * Without this the channels surfaces sat on stale ceilings for minutes after
 * an automation save made on another tab/session. Existing event behavior
 * (`channel_settings_changed`, `emergency_stop_changed`) stays pinned here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useChannelSettingsSSE } from '../useChannelSettingsSSE';

// Captured SSE handlers: event name → handler, populated by the mocked client.
const handlers = vi.hoisted(() => new Map<string, (data?: any) => void>());

vi.mock('@/api/sse-client', () => {
  const client = {
    on: (event: string, handler: (data?: any) => void) => {
      handlers.set(event, handler);
      return client;
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  return { createSSEClient: () => client };
});

vi.mock('@/app/lib/auth', () => ({
  authService: { getCurrentShopId: () => 'shop-1' },
}));

const renderWithClient = (client: QueryClient) => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useChannelSettingsSSE(), { wrapper });
};

describe('useChannelSettingsSSE', () => {
  beforeEach(() => {
    handlers.clear();
    // The hook no-ops without EventSource (SSR/unit default); stub it so the
    // shop-scoped listener wiring is exercised.
    vi.stubGlobal('EventSource', class {
      close() {}
      addEventListener() {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('invalidates the shop-ai cache keys when ai_reply_mode_changed arrives', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { unmount } = renderWithClient(client);

    expect(handlers.has('ai_reply_mode_changed')).toBe(true);
    handlers.get('ai_reply_mode_changed')!();

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['shop-ai-settings'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channels'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channel-settings'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    unmount();
  });

  it('keeps emergency_stop_changed invalidating the same four key sets', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { unmount } = renderWithClient(client);

    handlers.get('emergency_stop_changed')!();

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['shop-ai-settings'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channels'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channel-settings'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    unmount();
  });

  // Task 6 review (Important-1): pages that keep a LOCAL (non-query) copy of
  // the ceiling — BusinessAutomationDefaults — must be able to reconcile on
  // the same shop-scoped events. The optional callback fires AFTER the same
  // invalidations, on BOTH ceiling events, and never on the channel-scoped one.
  it('invokes onShopCeilingChanged on ceiling events only (and still invalidates)', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const onShopCeilingChanged = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { unmount } = renderHook(() => useChannelSettingsSSE({ onShopCeilingChanged }), { wrapper });

    handlers.get('emergency_stop_changed')!();
    expect(onShopCeilingChanged).toHaveBeenCalledTimes(1);
    handlers.get('ai_reply_mode_changed')!();
    expect(onShopCeilingChanged).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['shop-ai-settings'] });

    handlers.get('channel_settings_changed')!({ channel_id: 'ch-9' });
    expect(onShopCeilingChanged).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('keeps channel_settings_changed scoped: list, the named channel, conversations only', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { unmount } = renderWithClient(client);

    handlers.get('channel_settings_changed')!({ channel_id: 'ch-9' });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channels'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channel-settings', 'ch-9'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['shop-ai-settings'] });
    unmount();
  });
});
