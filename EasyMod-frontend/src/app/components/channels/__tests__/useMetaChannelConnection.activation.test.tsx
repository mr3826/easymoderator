/**
 * P0 activation fixes (2026-12-01) on the connect hook:
 *  - popup opens SYNCHRONOUSLY within user activation (mobile blocker fix)
 *  - popup blocked → same-tab redirect fallback (pending state owned by
 *    OAuthCallbackPage + mount resume)
 *  - mount resume consumes the pending {code,state}, verifies the nonce, and
 *    lands on page-select carrying the backend's discoveryReason/supportRef
 */
import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  useMetaChannelConnection,
  OAUTH_NONCE_KEY,
  OAUTH_PENDING_KEY,
  OAUTH_SAMETAB_MARKER_KEY,
} from '../useMetaChannelConnection';

const {
  mockListMetaChannels,
  mockInitiateMetaOAuth,
  mockHandleMetaOAuthCallback,
} = vi.hoisted(() => ({
  mockListMetaChannels: vi.fn(),
  mockInitiateMetaOAuth: vi.fn(),
  mockHandleMetaOAuthCallback: vi.fn(),
}));

vi.mock('@/api/domains/meta-channels', () => ({
  listMetaChannels: mockListMetaChannels,
  getMetaCapabilities: vi.fn().mockResolvedValue({ portfolioDiscoveryEnabled: false, portfolioReason: null, historyPreviewEnabled: false, pagePostReferenceEnabled: false }),
  initiateMetaOAuth: mockInitiateMetaOAuth,
  handleMetaOAuthCallback: mockHandleMetaOAuthCallback,
  connectMetaAsset: vi.fn(),
  pingMetaChannel: vi.fn(),
  disconnectMetaChannel: vi.fn(),
  reconnectMetaChannel: vi.fn(),
  getMetaChannelConsentSummary: vi.fn(),
  updateMetaChannelPurposeLabel: vi.fn(),
  channelQueryKeys: { list: () => ['channels'], capabilities: () => ['channel-capabilities'], settings: (id: string) => ['channel-settings', id] },
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const NONCE = 'facebook:shop-1:user-1:0123456789abcdef0123456789abcdef';
const REDIRECT_URL = `https://www.facebook.com/v22.0/dialog/oauth?config_id=1&state=${NONCE}`;
const flushPromises = () => new Promise((r) => setTimeout(r, 0));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const openMock = vi.fn();
const assignMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  mockListMetaChannels.mockResolvedValue([]);
  Object.defineProperty(window, 'open', { configurable: true, writable: true, value: openMock });
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { ...window.location, origin: window.location.origin, assign: assignMock, href: '' },
  });
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    writable: true,
    value: class {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      close = vi.fn();
      postMessage = vi.fn();
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('popup user-activation fix', () => {
  it('opens the popup synchronously (about:blank) and navigates it after initiate resolves', async () => {
    let resolveInitiate: (v: { redirectUrl: string; state: string }) => void = () => {};
    mockInitiateMetaOAuth.mockReturnValue(
      new Promise((resolve) => { resolveInitiate = resolve; }),
    );
    const popup = { closed: false, close: vi.fn(), location: { href: '' } } as unknown as Window;
    openMock.mockReturnValue(popup);

    const rendered = renderHook(() => useMetaChannelConnection(), { wrapper });

    await act(async () => {
      rendered.result.current.handleConnect();
      // window.open must ALREADY have happened even though initiate is pending
      expect(openMock).toHaveBeenCalledWith('about:blank', 'meta_oauth', expect.any(String));
      resolveInitiate({ redirectUrl: REDIRECT_URL, state: NONCE });
      await flushPromises();
    });

    expect(popup.location?.href).toBe(REDIRECT_URL);
  });

  it('falls back to a same-tab redirect when the popup is blocked', async () => {
    openMock.mockReturnValue(null);
    mockInitiateMetaOAuth.mockResolvedValue({ redirectUrl: REDIRECT_URL, state: NONCE });

    const rendered = renderHook(() => useMetaChannelConnection(), { wrapper });
    await act(async () => {
      rendered.result.current.handleConnect();
      await flushPromises();
    });

    expect(assignMock).toHaveBeenCalledWith(REDIRECT_URL);
    // The same-tab marker is what lets OAuthCallbackPage distinguish a real
    // same-tab return from a COOP-severed popup (no duplicate exchange).
    expect(sessionStorage.getItem(OAUTH_SAMETAB_MARKER_KEY)).toBe("1");
  });
});

describe('same-tab resume on mount', () => {
  it('consumes pending {code,state}, verifies the nonce, and reaches page-select with the backend reason', async () => {
    sessionStorage.setItem(OAUTH_PENDING_KEY, JSON.stringify({ code: 'code-9', state: NONCE }));
    sessionStorage.setItem(OAUTH_NONCE_KEY, NONCE);
    mockHandleMetaOAuthCallback.mockResolvedValue({
      pages: [],
      tempToken: 'tmp-1',
      reconnectChannelId: null,
      reconnectAssetId: null,
      discoveryReason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
      supportRef: 'req-support-1',
    });

    const rendered = renderHook(() => useMetaChannelConnection(), { wrapper });
    await act(async () => { await flushPromises(); });

    expect(mockHandleMetaOAuthCallback).toHaveBeenCalledWith('code-9', NONCE);
    expect(sessionStorage.getItem(OAUTH_PENDING_KEY)).toBeNull();
    expect(rendered.result.current.activeOAuth).toMatchObject({
      step: 'page-select',
      discoveryReason: 'AUTHORIZED_PAGE_HYDRATION_FAILED',
      supportRef: 'req-support-1',
    });
  });

  it('rejects a pending payload whose state no longer matches the stored nonce', async () => {
    sessionStorage.setItem(OAUTH_PENDING_KEY, JSON.stringify({ code: 'code-9', state: 'forged-state' }));
    sessionStorage.setItem(OAUTH_NONCE_KEY, NONCE);

    const rendered = renderHook(() => useMetaChannelConnection(), { wrapper });
    await act(async () => { await flushPromises(); });

    expect(mockHandleMetaOAuthCallback).not.toHaveBeenCalled();
    expect(rendered.result.current.activeOAuth).toBeNull();
    expect(sessionStorage.getItem(OAUTH_PENDING_KEY)).toBeNull();
  });
});
