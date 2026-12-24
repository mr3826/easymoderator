/**
 * ChannelConnectionManager — extraction-parity + moved ChatSettings pin
 * (TEST_STRATEGY §4: the "no Page-level AI control" pin now lives here).
 */
import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ChannelConnectionManager, {
  ChannelHealthGrid,
} from '@/app/components/channels/ChannelConnectionManager';
import type { MetaChannel } from '@/api/domains/meta-channels';

const channel: MetaChannel = {
  id: 'mc-1',
  shopId: 'shop-1',
  platform: 'facebook',
  metaAssetId: 'page-1',
  displayName: 'My Facebook Page',
  pictureUrl: null,
  status: 'CONNECTED',
  isHealthy: true,
  needsReconnect: false,
  lastError: null,
  tokenExpiresAt: null,
  tokenLastRefreshedAt: new Date().toISOString(),
  webhookSubscribedFields: ['messages'],
  webhookLastVerifiedAt: new Date().toISOString(),
  connectedAt: new Date().toISOString(),
  disconnectedAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  purposeLabel: null,
};

vi.mock('@/api/domains/meta-channels', () => ({
  listMetaChannels: vi.fn().mockResolvedValue([]),
  getMetaCapabilities: vi.fn().mockResolvedValue({ portfolioDiscoveryEnabled: false, portfolioReason: null, historyPreviewEnabled: false, pagePostReferenceEnabled: false }),
  initiateMetaOAuth: vi.fn(),
  handleMetaOAuthCallback: vi.fn(),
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

import { listMetaChannels } from '@/api/domains/meta-channels';

// The manager drives the shared react-query cache via the connection hook.
function renderManager(props: { embedded?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChannelConnectionManager {...props} />
    </QueryClientProvider>,
  );
}

describe('ChannelConnectionManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listMetaChannels).mockResolvedValue([channel]);
  });

  it('renders the connection surface without a Page-level AI participation control', async () => {
    renderManager();

    expect(await screen.findByText('Page settings')).toBeInTheDocument();
    expect(screen.queryByText(/Page AI participation/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/AI will not draft or send replies for this Page/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/automatic replies for this Page/i)).not.toBeInTheDocument();
    // The labeled narrow-only override lives on the channel detail surface,
    // never on the connection manager.
    expect(screen.queryByTestId('channel-mode-override')).not.toBeInTheDocument();
  });

  it('renders the health grid for a healthy channel without behaviour change', async () => {
    renderManager();

    await waitFor(() => {
      expect(screen.getByTestId('channel-health-grid')).toBeInTheDocument();
      expect(screen.getAllByText('Connected').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Active').length).toBeGreaterThan(0);
      // A8 F-4: the token cell only knows the stored expiry timestamp, so it
      // must read as a timestamp claim, not a provider-verified "Valid".
      expect(screen.getAllByText('Still valid').length).toBeGreaterThan(0);
      expect(screen.queryByText('Valid')).not.toBeInTheDocument();
    });
  });

  it('embedded mode is connector-only: no header and no duplicate channel grid', async () => {
    renderManager({ embedded: true });
    // The overview owns the channel grid; the embedded manager only connects.
    expect(
      await screen.findByRole('button', { name: /Add another Facebook Page/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Page settings')).not.toBeInTheDocument();
    expect(screen.queryByTestId('channel-health-grid')).not.toBeInTheDocument();
  });

  it('ChannelHealthGrid is pure presentation and takes a channel', () => {
    render(<ChannelHealthGrid channel={{ ...channel, status: 'TOKEN_EXPIRED', tokenExpiresAt: new Date(Date.now() - 1000).toISOString() }} />);
    expect(screen.getByTestId('channel-health-grid')).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
  });
});
