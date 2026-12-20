import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ChannelsOverview from '@/app/components/channels/ChannelsOverview';
import { TOKEN_EXPIRY_WARNING_DAYS } from '@/app/components/channels/channelAutomation';
import type { MetaChannel } from '@/api/domains/meta-channels';
import type { ChannelAutomationWarning } from '@/api/types/conversation';

type ListedChannel = MetaChannel & { warnings?: ChannelAutomationWarning[] };

const metaApi = vi.hoisted(() => ({
  listMetaChannels: vi.fn(),
  getMetaChannelSettings: vi.fn(),
}));
const shopApi = vi.hoisted(() => ({
  getShopAISettings: vi.fn(),
  emergencyStop: vi.fn(),
  emergencyResume: vi.fn(),
}));
const auth = vi.hoisted(() => ({ getCurrentShop: vi.fn() }));

vi.mock('@/api/domains/meta-channels', () => metaApi);
vi.mock('@/api/domains/shop', () => shopApi);
vi.mock('@/app/lib/auth', () => ({ authService: auth }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/app/components/channels/useMetaChannelConnection', () => ({
  useMetaChannelConnection: () => ({
    channels: [],
    isLoading: false,
    loadError: null,
    fetchChannels: vi.fn(),
    activeOAuth: null,
    availablePages: [],
    selectedPageIds: new Set(),
    isConnectingPage: false,
    handleConnect: vi.fn(),
    handleCancelOAuth: vi.fn(),
    handleRetryOAuthAssetLookup: vi.fn(),
    togglePageSelection: vi.fn(),
    handleConnectPages: vi.fn(),
    testingId: null,
    disconnectingId: null,
    confirmDisconnect: null,
    setConfirmDisconnect: vi.fn(),
    handleTestPipeline: vi.fn(),
    handleDisconnect: vi.fn(),
    handleReconnect: vi.fn(),
    consentByChannelId: {},
    expandedConsentChannelId: null,
    loadingConsentId: null,
    handleToggleConsent: vi.fn(),
    savingLabelId: null,
    handleSavePurposeLabel: vi.fn(),
    permissionsExpanded: false,
    setPermissionsExpanded: vi.fn(),
  }),
}));

const baseChannel = (id: string, over: Partial<ListedChannel> = {}): ListedChannel => ({
  id,
  shopId: 'shop-1',
  platform: 'facebook',
  metaAssetId: `page-${id}`,
  displayName: `Page ${id}`,
  pictureUrl: null,
  status: 'CONNECTED',
  isHealthy: true,
  needsReconnect: false,
  lastError: null,
  tokenExpiresAt: null,
  tokenLastRefreshedAt: null,
  webhookSubscribedFields: ['messages'],
  webhookLastVerifiedAt: new Date().toISOString(),
  connectedAt: null,
  disconnectedAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  purposeLabel: null,
  effective_mode: 'MANUAL',
  mode_source: 'business_default',
  override_count: 0,
  emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
  billing_ai_active: true,
  ...over,
});

const renderOverview = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChannelsOverview />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('ChannelsOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.getCurrentShop.mockReturnValue({ role: 'owner' });
    shopApi.getShopAISettings.mockResolvedValue({
      automation_mode: 'AUTO',
      emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
    });
  });

  it('shows the Inherited / Overridden / Clamped / STOPPED / PAUSED-billing badges', async () => {
    metaApi.listMetaChannels.mockResolvedValue([
      baseChannel('inherit'),
      baseChannel('override', { mode_source: 'channel_override', override_count: 1 }),
      baseChannel('clamped', { warnings: ['override_clamped_by_business'] }),
      baseChannel('stopped', {
        emergency_stop: { active: true, at: null, by: null, source: 'merchant', prior_mode: 'AUTO' },
      }),
      baseChannel('billing', { billing_ai_active: false }),
    ]);

    renderOverview();

    await waitFor(() => {
      expect(screen.getByTestId('channel-badge-inherit')).toHaveTextContent('Inherited');
      expect(screen.getByTestId('channel-badge-override')).toHaveTextContent('Page setting');
      expect(screen.getByTestId('channel-badge-clamped')).toHaveTextContent('Limited by shop');
      expect(screen.getByTestId('channel-badge-stopped')).toHaveTextContent('Stopped');
      expect(screen.getByTestId('channel-badge-billing')).toHaveTextContent('Replies paused');
    });
    // Warnings come from the list payload; no per-channel settings GET.
    expect(screen.getByTestId('channel-card-clamped')).toHaveTextContent(
      'A Page setting was limited by the shop default.',
    );
    expect(metaApi.getMetaChannelSettings).not.toHaveBeenCalled();
  });

  it('renders an empty state with a connect call to action', async () => {
    metaApi.listMetaChannels.mockResolvedValue([]);
    renderOverview();

    expect(await screen.findByText('No Pages connected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Connect a Page/i })).toBeInTheDocument();
  });

  it('offers an add-another control once a Page is connected (defect 1) and opens the connector', async () => {
    metaApi.listMetaChannels.mockResolvedValue([baseChannel('p1')]);
    renderOverview();

    const addBtn = await screen.findByTestId('channels-add-another');
    expect(addBtn).toBeInTheDocument();
    expect(screen.queryByText('No Pages connected')).not.toBeInTheDocument();

    fireEvent.click(addBtn);
    expect(await screen.findByRole('button', { name: /Connect Facebook Page/i })).toBeInTheDocument();
    // The embedded connector is connector-only: the Page is listed once (the
    // overview grid), never duplicated by the manager's own channel grid.
    expect(screen.getAllByText('Page p1')).toHaveLength(1);
  });

  it('renders an error with retry that refetches', async () => {
    metaApi.listMetaChannels.mockRejectedValueOnce(new Error('boom'));
    renderOverview();

    expect(await screen.findByText(/Your Pages could not load/i)).toBeInTheDocument();
    metaApi.listMetaChannels.mockResolvedValue([baseChannel('c1')]);
    screen.getByRole('button', { name: /Retry/i }).click();
    await waitFor(() => expect(metaApi.listMetaChannels).toHaveBeenCalledTimes(2));
  });

  it('links each card to its channel detail', async () => {
    metaApi.listMetaChannels.mockResolvedValue([baseChannel('c1')]);
    renderOverview();

    const link = await screen.findByRole('link', { name: /Manage/i });
    expect(link).toHaveAttribute('href', '/manage-shop/channels/c1');
  });

  // Task 4 (A2): the landing names its two destinations — the Page grid under
  // the "Facebook Pages" title and the retitled "Reply defaults" summary card
  // carrying the "All Pages" scope label.
  it('presents the Reply defaults destination with its All Pages scope label', async () => {
    metaApi.listMetaChannels.mockResolvedValue([baseChannel('p1')]);
    renderOverview();

    expect(await screen.findByRole('heading', { name: 'Facebook Pages' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: 'Reply defaults' })).toBeInTheDocument();
    expect(screen.getByText('All Pages')).toBeInTheDocument();
    // The Edit destination of the defaults card is unchanged.
    expect(screen.getByRole('link', { name: /Edit defaults/i })).toHaveAttribute(
      'href',
      '/manage-shop/automation',
    );
  });

  // Task 4 (B5): ONE threshold (TOKEN_EXPIRY_WARNING_DAYS) drives the warning;
  // 10 days out is inside it, 20 days out is not.
  it('warns on token expiry from the shared TOKEN_EXPIRY_WARNING_DAYS threshold', async () => {
    expect(TOKEN_EXPIRY_WARNING_DAYS).toBe(14);
    const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    metaApi.listMetaChannels.mockResolvedValue([
      baseChannel('soon', { tokenExpiresAt: isoIn(10) }),
      baseChannel('later', { tokenExpiresAt: isoIn(20) }),
    ]);
    renderOverview();

    await waitFor(() => expect(screen.getByTestId('channel-card-soon')).toBeInTheDocument());
    expect(screen.getByTestId('channel-card-soon')).toHaveTextContent(
      'Your Page connection expires within 14 days.',
    );
    expect(screen.getByTestId('channel-card-later')).not.toHaveTextContent(
      'Your Page connection expires within 14 days.',
    );
  });
});