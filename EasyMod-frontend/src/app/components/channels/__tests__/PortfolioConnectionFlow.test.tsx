import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ChannelConnectionManager from '@/app/components/channels/ChannelConnectionManager';
import { OAUTH_NONCE_KEY } from '@/app/components/channels/useMetaChannelConnection';
import i18n from '@/i18n';

const metaApi = vi.hoisted(() => ({
  listMetaChannels: vi.fn(),
  getMetaCapabilities: vi.fn(),
  initiateMetaOAuth: vi.fn(),
  handleMetaOAuthCallback: vi.fn(),
}));

vi.mock('@/api/domains/meta-channels', () => ({
  listMetaChannels: metaApi.listMetaChannels,
  getMetaCapabilities: metaApi.getMetaCapabilities,
  initiateMetaOAuth: metaApi.initiateMetaOAuth,
  handleMetaOAuthCallback: metaApi.handleMetaOAuthCallback,
  connectMetaAsset: vi.fn(),
  pingMetaChannel: vi.fn(),
  disconnectMetaChannel: vi.fn(),
  reconnectMetaChannel: vi.fn(),
  getMetaChannelConsentSummary: vi.fn(),
  updateMetaChannelPurposeLabel: vi.fn(),
  channelQueryKeys: {
    list: () => ['channels'],
    capabilities: () => ['channel-capabilities'],
    settings: (id: string) => ['channel-settings', id],
  },
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const NONCE = 'portfolio-nonce-123';

let lastBroadcastChannel: { onmessage: ((event: { data: unknown }) => void) | null } | null = null;

function renderManager() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChannelConnectionManager embedded />
    </QueryClientProvider>,
  );
}

function capabilities(overrides: Record<string, unknown> = {}) {
  return {
    portfolioDiscoveryEnabled: true,
    portfolioReason: null,
    historyPreviewEnabled: false,
    pagePostReferenceEnabled: false,
    ...overrides,
  };
}

const page = {
  id: 'page-1',
  name: 'Review Page',
  category: null,
  pictureUrl: null,
  tasks: ['MESSAGING', 'MANAGE'],
  connectable: true,
  reason: null,
};

async function startPortfolioAndResolveCallback(callbackResult: Record<string, unknown>) {
  metaApi.handleMetaOAuthCallback.mockResolvedValue(callbackResult);
  renderManager();

  const portfolioButton = await screen.findByRole('button', {
    name: /Find Pages in a Business Portfolio/i,
  });
  await waitFor(() => expect(portfolioButton).not.toBeDisabled());
  await act(async () => {
    fireEvent.click(portfolioButton);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(metaApi.initiateMetaOAuth).toHaveBeenCalledWith('facebook', { connectionPath: 'portfolio' });

  const state = sessionStorage.getItem(OAUTH_NONCE_KEY);
  await act(async () => {
    lastBroadcastChannel?.onmessage?.({
      data: { type: 'OAUTH_SUCCESS', code: 'code-1234567890', state },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('Portfolio connection flow (frontend control behind server capability)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    sessionStorage.clear();
    lastBroadcastChannel = null;
    await i18n.changeLanguage('en');
    metaApi.listMetaChannels.mockResolvedValue([]);
    metaApi.initiateMetaOAuth.mockResolvedValue({
      redirectUrl: `https://app.example.test/oauth/callback?state=${NONCE}`,
      state: NONCE,
    });
    vi.spyOn(window, 'open').mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      writable: true,
      value: class {
        onmessage: ((event: { data: unknown }) => void) | null = null;
        constructor() {
          lastBroadcastChannel = this;
        }
        close = vi.fn();
        postMessage = vi.fn();
      },
    });
  });

  it('hides the opt-in control for an unlisted shop and does not ask existing shops to reconnect', async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(
      capabilities({ portfolioDiscoveryEnabled: false, portfolioReason: null }),
    );

    renderManager();

    expect(await screen.findByRole('button', { name: /Add another Facebook Page|Connect Facebook Page/i }))
      .toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Find Pages in a Business Portfolio/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Reconnect/i)).not.toBeInTheDocument();
  });

  it('granted: starts the portfolio path and groups discovered Pages under the Business Portfolio', async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(capabilities());
    await startPortfolioAndResolveCallback({
      pages: [page],
      tempToken: 'tmp-token-value-123456789012345678901234567890',
      reconnectChannelId: null,
      reconnectAssetId: null,
      portfolios: [{ businessId: 'b-1', businessName: 'Review Business Portfolio', pages: [{ id: 'page-1', name: 'Review Page' }] }],
      portfolioDiscovery: { status: 'COMPLETE', reason: null },
    });

    expect(await screen.findByText('Business Portfolio')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Review Business Portfolio' })).toBeInTheDocument();
    expect(screen.getByText('Review Page')).toBeInTheDocument();
    expect(screen.queryByText(/was not granted/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be verified/i)).not.toBeInTheDocument();
  });

  it('denied: shows the permission-denied message and no selectable Pages', async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(capabilities());
    await startPortfolioAndResolveCallback({
      pages: [],
      tempToken: 'tmp-token-value-123456789012345678901234567890',
      reconnectChannelId: null,
      reconnectAssetId: null,
      portfolios: [],
      portfolioDiscovery: { status: 'DENIED', reason: 'PORTFOLIO_PERMISSION_MISSING' },
    });

    expect(await screen.findByText(/Business Portfolio access was not granted/i)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('partial: shows the partial warning while keeping verified Pages selectable', async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(capabilities());
    await startPortfolioAndResolveCallback({
      pages: [page],
      tempToken: 'tmp-token-value-123456789012345678901234567890',
      reconnectChannelId: null,
      reconnectAssetId: null,
      portfolios: [{ businessId: 'b-1', businessName: 'Review Business Portfolio', pages: [{ id: 'page-1', name: 'Review Page' }] }],
      portfolioDiscovery: { status: 'PARTIAL', reason: 'PORTFOLIO_DISCOVERY_PARTIAL' },
    });

    expect(await screen.findByText(/Some portfolio Pages could not be verified/i)).toBeInTheDocument();
    expect(screen.getByText('Review Page')).toBeInTheDocument();
  });

  it('no business: shows the honest empty state for an account with no Business Portfolio', async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(capabilities());
    await startPortfolioAndResolveCallback({
      pages: [],
      tempToken: 'tmp-token-value-123456789012345678901234567890',
      reconnectChannelId: null,
      reconnectAssetId: null,
      portfolios: [],
      portfolioDiscovery: { status: 'COMPLETE', reason: 'PORTFOLIO_NO_BUSINESSES' },
    });

    expect(await screen.findByText(/couldn.{0,3}t see any Pages for that Facebook account/i)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
