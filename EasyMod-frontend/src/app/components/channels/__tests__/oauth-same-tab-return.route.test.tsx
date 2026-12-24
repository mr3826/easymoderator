/**
 * Route-level integration for the SAME-TAB OAuth return (Codex finding
 * r4755415332, pilot merge blocker).
 *
 * Unlike the isolated hook tests, this exercises the REAL handoff:
 *   OAuthCallbackPage (top-level, no opener, marker set) → pending payload
 *   → ChannelsOverview mounts with the connector auto-opened → the hook's
 *   resume consumes the pending exactly once → page-select renders.
 * Plus the COOP discriminator: a popup whose opener was severed (opener
 * null, marker absent) must NOT write a pending payload — no duplicate
 * exchange path.
 */
import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const {
  mockListMetaChannels,
  mockHandleMetaOAuthCallback,
  mockToastError,
} = vi.hoisted(() => ({
  mockListMetaChannels: vi.fn(),
  mockHandleMetaOAuthCallback: vi.fn(),
  mockToastError: vi.fn(),
}));

vi.mock('@/api/domains/meta-channels', () => ({
  listMetaChannels: mockListMetaChannels,
  getMetaCapabilities: vi.fn().mockResolvedValue({ portfolioDiscoveryEnabled: false, portfolioReason: null, historyPreviewEnabled: false, pagePostReferenceEnabled: false }),
  initiateMetaOAuth: vi.fn(),
  handleMetaOAuthCallback: mockHandleMetaOAuthCallback,
  connectMetaAsset: vi.fn(),
  pingMetaChannel: vi.fn(),
  disconnectMetaChannel: vi.fn(),
  reconnectMetaChannel: vi.fn(),
  getMetaChannelConsentSummary: vi.fn(),
  updateMetaChannelPurposeLabel: vi.fn(),
  getMetaChannelSettings: vi.fn().mockResolvedValue({}),
  updateMetaChannelSettings: vi.fn(),
  channelQueryKeys: { list: () => ['channels'], capabilities: () => ['channel-capabilities'], settings: (id: string) => ['channel-settings', id] },
}));
vi.mock('@/api/domains/shop', () => ({
  getShopAISettings: vi.fn().mockResolvedValue({
    automation_mode: 'MANUAL',
    emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
  }),
}));
vi.mock('@/app/lib/auth', () => ({
  authService: { getCurrentShop: () => ({ role: 'owner' }) },
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: mockToastError, warning: vi.fn() },
}));

class FakeBroadcastChannel {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  postMessage() {}
  close() {}
}
vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

const NONCE = 'facebook:shop-1:user-1:0123456789abcdef0123456789abcdef';
const PENDING_KEY = 'easymod_oauth_pending';
const MARKER_KEY = 'easymod_oauth_same_tab_return';
const NONCE_KEY = 'easymod_oauth_nonce';

// Single Router per render (each caller provides its own MemoryRouter).
async function renderWithProviders(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
  await waitFor(() => undefined);
  return view;
}

describe('same-tab OAuth return → ChannelsOverview (route integration)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mockListMetaChannels.mockResolvedValue([]);
    // jsdom: top-level window has no opener — the genuine same-tab case.
    Object.defineProperty(window, 'opener', { configurable: true, writable: true, value: null });
    // The callback page tries window.close() + a 120ms location.href redirect;
    // stub both so the test window survives across cases in this file.
    vi.spyOn(window, 'close').mockImplementation(() => {});
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...window.location, origin: window.location.origin, assign: vi.fn(), href: '' },
    });
  });

  it('callback page writes a pending payload ONLY for a marker-tagged same-tab return', async () => {
    const { default: OAuthCallbackPage } = await import('@/app/components/OAuthCallbackPage');
    sessionStorage.setItem(MARKER_KEY, '1');

    await renderWithProviders(
      <MemoryRouter initialEntries={[`/channels/oauth-callback?code=code-9&state=${NONCE}`]}>
        <Routes>
          <Route path="/channels/oauth-callback" element={<OAuthCallbackPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
    expect(pending).toMatchObject({ code: 'code-9', state: NONCE });
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
    // The callback page itself never exchanges the code — the resume does.
    expect(mockHandleMetaOAuthCallback).not.toHaveBeenCalled();
  });

  it('COOP-severed popup return (opener null, NO marker) writes no pending — no duplicate exchange path', async () => {
    const { default: OAuthCallbackPage } = await import('@/app/components/OAuthCallbackPage');
    // Marker deliberately absent: this window was opened as a popup and the
    // opener reference was severed by Facebook's COOP.

    await renderWithProviders(
      <MemoryRouter initialEntries={[`/channels/oauth-callback?code=code-9&state=${NONCE}`]}>
        <Routes>
          <Route path="/channels/oauth-callback" element={<OAuthCallbackPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
    expect(mockHandleMetaOAuthCallback).not.toHaveBeenCalled();
  });

  it('pending return auto-opens the connector and resumes exactly once to page-select', async () => {
    const { default: ChannelsOverview } = await import('@/app/components/channels/ChannelsOverview');
    sessionStorage.setItem(NONCE_KEY, NONCE);
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ code: 'code-9', state: NONCE }));
    mockHandleMetaOAuthCallback.mockResolvedValue({
      pages: [{
        id: 'page-9', name: 'Resume Target Page', category: null, pictureUrl: null,
        tasks: ['MESSAGING', 'MANAGE'], connectable: true, reason: null,
      }],
      tempToken: 'tmp-1',
      reconnectChannelId: null,
      reconnectAssetId: null,
      discoveryReason: null,
      supportRef: null,
    });

    await renderWithProviders(
      <MemoryRouter initialEntries={["/manage-shop/channels"]}>
        <Routes>
          <Route path="/manage-shop/channels" element={<ChannelsOverview />} />
        </Routes>
      </MemoryRouter>,
    );

    // No extra Connect click: the picker appears automatically, and the code
    // was exchanged EXACTLY once.
    expect(await screen.findByText('Resume Target Page', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(mockHandleMetaOAuthCallback).toHaveBeenCalledTimes(1);
    expect(mockHandleMetaOAuthCallback).toHaveBeenCalledWith('code-9', NONCE);
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull(); // consumed once
  });

  it('empty picker with a reason renders the accurate recovery state automatically', async () => {
    const { default: ChannelsOverview } = await import('@/app/components/channels/ChannelsOverview');
    sessionStorage.setItem(NONCE_KEY, NONCE);
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ code: 'code-9', state: NONCE }));
    mockHandleMetaOAuthCallback.mockResolvedValue({
      pages: [],
      tempToken: 'tmp-1',
      reconnectChannelId: null,
      reconnectAssetId: null,
      // Niloy 2026-12-02 shape: EXPLICIT business grant, zero personal Pages.
      discoveryReason: 'GRANTED_PAGE_NOT_PERSONALLY_ACCESSIBLE',
      supportRef: '11111111-1111-4111-8111-111111111111',
    });

    await renderWithProviders(
      <MemoryRouter initialEntries={["/manage-shop/channels"]}>
        <Routes>
          <Route path="/manage-shop/channels" element={<ChannelsOverview />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(
      await screen.findByText("Your Facebook account can't manage this Page yet", {}, { timeout: 4000 }),
    ).toBeInTheDocument();
    // Actionable recovery: the card must show the assignment steps, not blame.
    expect(
      screen.getByText(/ask the business admin to give your Facebook account full control/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/This is on Facebook/i)).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'Cancel' })).toHaveLength(1);
  });

  it('forged/mismatched state fails safely without exchanging', async () => {
    const { default: ChannelsOverview } = await import('@/app/components/channels/ChannelsOverview');
    sessionStorage.setItem(NONCE_KEY, NONCE);
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ code: 'code-9', state: 'forged-state' }));

    await renderWithProviders(
      <MemoryRouter initialEntries={["/manage-shop/channels"]}>
        <Routes>
          <Route path="/manage-shop/channels" element={<ChannelsOverview />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockHandleMetaOAuthCallback).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });
});
