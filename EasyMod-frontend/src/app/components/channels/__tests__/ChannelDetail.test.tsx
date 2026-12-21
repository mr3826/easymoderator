import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import ChannelDetail from '@/app/components/channels/ChannelDetail';
import { TOKEN_EXPIRY_WARNING_DAYS } from '@/app/components/channels/channelAutomation';
import type { MetaChannel } from '@/api/domains/meta-channels';

const metaApi = vi.hoisted(() => ({
  listMetaChannels: vi.fn(),
  getMetaChannelSettings: vi.fn(),
  updateMetaChannelSettings: vi.fn(),
  updateMetaChannelPurposeLabel: vi.fn(),
}));
const shopApi = vi.hoisted(() => ({ getShopAISettings: vi.fn() }));
const auth = vi.hoisted(() => ({ getCurrentShop: vi.fn() }));

vi.mock('@/api/domains/meta-channels', () => ({
  ...metaApi,
  channelQueryKeys: {
    list: () => ['channels'],
    settings: (channelId: string) => ['channel-settings', channelId],
  },
}));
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

const channel: MetaChannel = {
  id: 'c1',
  shopId: 'shop-1',
  platform: 'facebook',
  metaAssetId: 'page-1',
  displayName: 'Page One',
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
  effective_mode: 'DRAFT',
  mode_source: 'channel_override',
  override_count: 1,
  billing_ai_active: true,
};

const makeSettings = (over: Record<string, unknown> = {}) => ({
  confidenceThresholdSend: 0.75,
  confidenceThresholdSuggest: 0.5,
  businessHours: null,
  allowOrderCreation: true,
  purposeLabel: null,
  overrides: { automation_mode: 'DRAFT' },
  effective: {
    automation_mode: 'DRAFT',
    confidence_threshold: 80,
    greeting: { enabled: false, custom_text: '' },
    business_hours: null,
    allow_order_creation: true,
    purpose_label: null,
  },
  mode_source: 'channel_override',
  warnings: [],
  emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
  billing_ai_active: true,
  deprecated_fields: ['confidenceThresholdSend', 'confidenceThresholdSuggest'],
  ...over,
});

// Task 6: the harness keeps a handle on the QueryClient so tests can drive a
// refetch exactly the way the SSE invalidation hook does.
let lastClient: QueryClient | null = null;

const renderDetail = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lastClient = client;
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/manage-shop/channels/c1']}>
        <Routes>
          <Route path="/manage-shop/channels/:channelId" element={<ChannelDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

// Routed variant so a test can NAVIGATE to a different channelId while the
// component stays mounted (the param-change re-seed branch).
const renderDetailRouted = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lastClient = client;
  const router = createMemoryRouter(
    [{ path: '/manage-shop/channels/:channelId', element: <ChannelDetail /> }],
    { initialEntries: ['/manage-shop/channels/c1'] },
  );
  return {
    router,
    ...render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
};

describe('ChannelDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.getCurrentShop.mockReturnValue({ role: 'owner' });
    metaApi.listMetaChannels.mockResolvedValue([channel]);
    metaApi.getMetaChannelSettings.mockResolvedValue(makeSettings());
    metaApi.updateMetaChannelSettings.mockImplementation((_id: string, patch: Record<string, unknown>) =>
      Promise.resolve(
        makeSettings(
          patch?.overrides && 'automation_mode' in (patch.overrides as object)
            ? (patch.overrides as Record<string, unknown>).automation_mode === null
              ? { overrides: {}, mode_source: 'business_default', effective: { ...makeSettings().effective, automation_mode: 'DRAFT' } }
              : { overrides: patch.overrides }
            : {},
        ),
      ),
    );
    metaApi.updateMetaChannelPurposeLabel.mockResolvedValue(channel);
    shopApi.getShopAISettings.mockResolvedValue({
      automation_mode: 'DRAFT',
      primary_language: 'bn',
      closing: { enabled: true, custom_text: 'ধন্যবাদ' },
      max_auto_order_value: 5000,
      emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
    });
  });

  it('shows the effective mode (aria-live) and its source', async () => {
    renderDetail();
    const effective = await screen.findByTestId('channel-effective-mode');
    expect(effective).toHaveAttribute('aria-live', 'polite');
    expect(effective).toHaveTextContent('Drafts for review');
    // A8 F-6(b): this line used to render i18next's internal failure text
    // ("key 'manageShop.channels.modeSource (en)' returned an object instead
    // of string.") because t() was called on an object node. Human copy only.
    const source = screen.getByTestId('channel-mode-source');
    expect(source).toHaveTextContent(/^Reply mode set by: This Page/);
    expect(source).not.toHaveTextContent(/returned an object/);
    expect(source).not.toHaveTextContent(/manageShop\.channels\./);
  });

  it('offers only narrow-only modes (never AUTO under a DRAFT ceiling)', async () => {
    renderDetail();
    await screen.findByTestId('channel-mode-override');

    expect(screen.getByRole('radio', { name: 'Drafts for review' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Manual replies only' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Automatic replies' })).not.toBeInTheDocument();
  });

  it('saves a narrower override', async () => {
    renderDetail();
    await screen.findByTestId('channel-mode-override');
    fireEvent.click(screen.getByRole('radio', { name: 'Manual replies only' }));

    await waitFor(() =>
      expect(metaApi.updateMetaChannelSettings).toHaveBeenCalledWith('c1', {
        overrides: { automation_mode: 'MANUAL' },
      }),
    );
  });

  it('reverts to inherit with a null PATCH and returns focus to the section', async () => {
    renderDetail();
    const revert = await screen.findByTestId('channel-override-revert-automation_mode');
    fireEvent.click(revert);

    await waitFor(() =>
      expect(metaApi.updateMetaChannelSettings).toHaveBeenCalledWith('c1', {
        overrides: { automation_mode: null },
      }),
    );
    await waitFor(() => expect(document.activeElement).toHaveAttribute('tabindex', '-1'));
  });

  it('is read-only for a manager with an accurate reason', async () => {
    auth.getCurrentShop.mockReturnValue({ role: 'manager' });
    renderDetail();

    await screen.findByTestId('channel-effective-mode');
    expect(screen.queryByTestId('channel-mode-override')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Only the shop owner can change a Page/i).length).toBeGreaterThan(0);
  });

  it('never renders the legacy dead thresholds as live controls', async () => {
    renderDetail();
    await screen.findByTestId('channel-effective-mode');

    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    expect(await screen.findByText('Confidence threshold')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('0.75')).not.toBeInTheDocument();
    expect(screen.queryByText(/confidenceThresholdSend/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));
    expect(await screen.findByText('Deprecated settings')).toBeInTheDocument();
    expect(screen.getByText('confidenceThresholdSend')).toBeInTheDocument();
  });

  it('saves business hours in the canonical day-slot shape with overnight ranges', async () => {
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Operating rules' }));

    const mondayLabel = screen.getByText('Mon').closest('label');
    fireEvent.click(mondayLabel!.querySelector('input')!);
    const timeInputs = document.querySelectorAll('input[type="time"]');
    fireEvent.change(timeInputs[1], { target: { value: '02:00' } });
    fireEvent.click(screen.getByTestId('channel-hours-save'));

    await waitFor(() => {
      const patch = metaApi.updateMetaChannelSettings.mock.calls[
        metaApi.updateMetaChannelSettings.mock.calls.length - 1
      ]?.[1] as { businessHours: Record<string, { open: string; close: string }> };
      expect(patch.businessHours.mon).toEqual({ open: '09:00', close: '02:00' });
    });
  });

  it('renders every stored slot, adds a slot, and saves the canonical array shape', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValue(
      makeSettings({
        businessHours: {
          timezone: 'Asia/Dhaka',
          mon: [
            { open: '09:00', close: '12:00' },
            { open: '14:00', close: '18:00' },
          ],
        },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Operating rules' }));

    expect(screen.getByLabelText('Opening time for Mon, slot 1')).toHaveValue('09:00');
    expect(screen.getByLabelText('Opening time for Mon, slot 2')).toHaveValue('14:00');

    fireEvent.click(screen.getByRole('button', { name: 'Add time slot for Mon' }));
    fireEvent.change(screen.getByLabelText('Opening time for Mon, slot 3'), {
      target: { value: '19:00' },
    });
    fireEvent.change(screen.getByLabelText('Closing time for Mon, slot 3'), {
      target: { value: '21:00' },
    });
    fireEvent.click(screen.getByTestId('channel-hours-save'));

    await waitFor(() => {
      const patch = metaApi.updateMetaChannelSettings.mock.calls[
        metaApi.updateMetaChannelSettings.mock.calls.length - 1
      ]?.[1] as { businessHours: Record<string, unknown> };
      expect(patch.businessHours).toEqual({
        timezone: 'Asia/Dhaka',
        mon: [
          { open: '09:00', close: '12:00' },
          { open: '14:00', close: '18:00' },
          { open: '19:00', close: '21:00' },
        ],
      });
    });
  });

  it('removes a slot with the accessible remove control', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValue(
      makeSettings({
        businessHours: {
          mon: [
            { open: '09:00', close: '12:00' },
            { open: '14:00', close: '18:00' },
          ],
        },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Operating rules' }));

    fireEvent.click(screen.getByRole('button', { name: 'Remove time slot 2 for Mon' }));
    expect(screen.queryByLabelText('Opening time for Mon, slot 2')).not.toBeInTheDocument();
    // The last remaining slot cannot be removed (an empty day is "closed").
    expect(screen.getByRole('button', { name: 'Remove time slot 1 for Mon' })).toBeDisabled();

    fireEvent.click(screen.getByTestId('channel-hours-save'));

    await waitFor(() => {
      const patch = metaApi.updateMetaChannelSettings.mock.calls[
        metaApi.updateMetaChannelSettings.mock.calls.length - 1
      ]?.[1] as { businessHours: Record<string, unknown> };
      expect(patch.businessHours).toEqual({
        mon: { open: '09:00', close: '12:00' },
      });
    });
  });

  it('warns about a closed-hours save and requires explicit confirmation', async () => {
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Operating rules' }));

    expect(screen.getByTestId('channel-hours-closed-warning')).toHaveTextContent(
      /automatic AI replies will be paused at all times/i,
    );

    fireEvent.click(screen.getByTestId('channel-hours-save'));
    expect(metaApi.updateMetaChannelSettings).not.toHaveBeenCalled();
    expect(screen.getByTestId('channel-hours-closed-confirm')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('channel-hours-closed-confirm')).not.toBeInTheDocument();
    expect(metaApi.updateMetaChannelSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('channel-hours-save'));
    fireEvent.click(screen.getByTestId('channel-hours-closed-confirm-save'));

    await waitFor(() =>
      expect(metaApi.updateMetaChannelSettings).toHaveBeenCalledWith('c1', { businessHours: {} }),
    );
  });

  it('saves a normal day-enabled schedule without a confirmation step', async () => {
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Operating rules' }));

    // Stored hours are NULL (always active); saving this all-disabled editor
    // state would instead save CLOSED every day, so the warning is honest.
    expect(screen.getByTestId('channel-hours-closed-warning')).toBeInTheDocument();
    const mondayLabel = screen.getByText('Mon').closest('label');
    fireEvent.click(mondayLabel!.querySelector('input')!);
    expect(screen.queryByTestId('channel-hours-closed-warning')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('channel-hours-save'));
    expect(screen.queryByTestId('channel-hours-closed-confirm')).not.toBeInTheDocument();

    await waitFor(() =>
      expect(metaApi.updateMetaChannelSettings).toHaveBeenCalledWith('c1', {
        businessHours: { mon: { open: '09:00', close: '18:00' } },
      }),
    );
  });

  it('locks override editing while the emergency stop is active', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValue(
      makeSettings({
        overrides: {},
        mode_source: 'emergency_stop',
        effective: { ...makeSettings().effective, automation_mode: 'MANUAL' },
        emergency_stop: {
          active: true,
          at: new Date().toISOString(),
          by: 'user-1',
          source: 'merchant',
          prior_mode: 'DRAFT',
        },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');

    expect(screen.getByTestId('channel-overrides-locked-by-stop')).toHaveTextContent(
      /Automation is locked while the emergency stop is on/i,
    );
    expect(screen.queryByRole('button', { name: 'Use a custom setting for this Page' })).not.toBeInTheDocument();
    expect(screen.getByTestId('channel-read-only-reason')).toHaveTextContent(
      /emergency stop is on/i,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    expect(screen.queryByRole('button', { name: 'Use a custom setting for this Page' })).not.toBeInTheDocument();
    expect(metaApi.updateMetaChannelSettings).not.toHaveBeenCalled();
  });

  it('hides a stored override editor while the emergency stop is active', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValue(
      makeSettings({
        mode_source: 'emergency_stop',
        effective: { ...makeSettings().effective, automation_mode: 'MANUAL' },
        emergency_stop: {
          active: true,
          at: new Date().toISOString(),
          by: 'user-1',
          source: 'merchant',
          prior_mode: 'DRAFT',
        },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');

    expect(screen.queryByTestId('channel-mode-override')).not.toBeInTheDocument();
    expect(screen.queryByTestId('channel-override-revert-automation_mode')).not.toBeInTheDocument();
    expect(metaApi.updateMetaChannelSettings).not.toHaveBeenCalled();
  });

  it('never seeds a Page override from a forced mode source', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValue(
      makeSettings({
        overrides: {},
        mode_source: 'shop_inactive',
        effective: { ...makeSettings().effective, automation_mode: 'MANUAL' },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');

    expect(screen.queryByRole('button', { name: 'Use a custom setting for this Page' })).not.toBeInTheDocument();
    expect(screen.getByTestId('channel-read-only-reason')).toHaveTextContent(
      /can.?t start yet/i,
    );
    expect(metaApi.updateMetaChannelSettings).not.toHaveBeenCalled();
  });

  // Stage 3 terminology policy: the Advanced diagnostics show the connection
  // state in merchant language and never surface raw enums / Graph scope names
  // / field tokens / secrets.
  it('surfaces merchant-readable connection diagnostics without raw scope tokens or secrets', async () => {
    metaApi.listMetaChannels.mockResolvedValue([
      {
        ...channel,
        webhookSubscribedFields: ['messages'],
        webhookLastVerifiedAt: '2026-11-19T10:00:00.000Z',
        tokenExpiresAt: '2099-01-01T00:00:00.000Z',
        lastError: null,
      },
    ]);
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));

    const diag = screen.getByTestId('channel-connection-diagnostics');
    expect(diag).toHaveTextContent('Connected');
    expect(diag).not.toHaveTextContent('CONNECTED');
    expect(diag).not.toHaveTextContent('pages_show_list');
    expect(diag).not.toHaveTextContent('pages_manage_metadata');
    expect(diag).not.toHaveTextContent('EAAG');
    expect(screen.queryByTestId('channel-mme-link-helper')).not.toBeInTheDocument();
  });

  // Task 4 (A2): the detail header names the selected Page, so the merchant
  // never confuses it with the shop-wide "All Pages" Reply-defaults scope.
  it('names the selected Page in the header', async () => {
    renderDetail();
    expect(await screen.findByRole('heading', { level: 1, name: 'Page One' })).toBeInTheDocument();
  });

  // Task 4 (B5): the detail chip shares the single TOKEN_EXPIRY_WARNING_DAYS
  // threshold with the overview (it used to hide inside 7d while the overview
  // warned inside 14d).
  it('shows the expiring-soon chip 10 days out — the shared 14-day threshold', async () => {
    metaApi.listMetaChannels.mockResolvedValue([
      { ...channel, tokenExpiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString() },
    ]);
    expect(TOKEN_EXPIRY_WARNING_DAYS).toBe(14);
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));

    expect(screen.getByTestId('channel-connection-diagnostics')).toHaveTextContent('Expiring soon');
  });

  it('does not show the expiring-soon chip 20 days out', async () => {
    metaApi.listMetaChannels.mockResolvedValue([
      { ...channel, tokenExpiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString() },
    ]);
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));

    await screen.findByTestId('channel-connection-diagnostics');
    expect(screen.getByTestId('channel-connection-diagnostics')).not.toHaveTextContent('Expiring soon');
  });

  it('shows sanitized m.me referral helper on Advanced tab only when interaction_choices is true', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValue(
      makeSettings({ interaction_choices: true }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));

    const helper = await screen.findByTestId('channel-mme-link-helper');
    const input = helper.querySelector('input')!;
    fireEvent.change(input, { target: { value: 'eid campaign 2026!' } });
    expect(helper).toHaveTextContent('https://m.me/page-1?ref=eidcampaign2026');
  });

  // Task 6 (B4): an SSE-triggered refetch (any new server copy) must NOT
  // clobber a section the merchant is editing; clean sections DO re-seed.
  it('preserves a dirty greeting draft across a settings refetch and re-seeds clean sections', async () => {
    // The AI-tab editors render only for stored overrides — seed both so the
    // draft inputs exist before the dirty/refetch dance.
    const initial = makeSettings({
      overrides: {
        automation_mode: 'DRAFT',
        confidence_threshold: 80,
        greeting: { enabled: false, custom_text: '' },
      },
    });
    const refetched = makeSettings({
      overrides: {
        automation_mode: 'DRAFT',
        confidence_threshold: 65,
        greeting: { enabled: true, custom_text: 'SERVER PUSHED GREETING' },
      },
      effective: {
        ...makeSettings().effective,
        confidence_threshold: 65,
        greeting: { enabled: true, custom_text: 'SERVER PUSHED GREETING' },
      },
      purposeLabel: 'Koru flagship',
    });
    metaApi.getMetaChannelSettings
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refetched);
    renderDetail();
    await screen.findByTestId('channel-effective-mode');

    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    const textarea = await screen.findByPlaceholderText('Optional greeting text (max 500 characters)');
    fireEvent.change(textarea, { target: { value: 'MY UNSAVED DRAFT' } });

    // Exactly what useChannelSettingsSSE does on channel_settings_changed.
    await act(async () => {
      await lastClient!.invalidateQueries({ queryKey: ['channel-settings', 'c1'] });
    });

    // The dirty section survives…
    expect(textarea).toHaveValue('MY UNSAVED DRAFT');
    // …while the untouched confidence and purpose sections adopt the server
    // copy (waitFor: the invalidate→refetch→re-seed chain settles on the next
    // event-loop tick, as react-query notifies outside the act scope).
    const confidenceInput = document.querySelector('#channel-panel-ai input[type="number"]') as HTMLInputElement;
    await waitFor(() => expect(confidenceInput).toHaveValue(65));
    expect(textarea).toHaveValue('MY UNSAVED DRAFT');
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));
    expect(await screen.findByLabelText('Purpose label', { selector: 'input' })).toHaveValue('Koru flagship');
  });

  // Task 6 (d): a real i18n language switch re-renders through the actual
  // react-i18next subscription; local draft state must survive the round-trip.
  it('preserves dirty drafts across a changeLanguage round-trip (en → bn → en)', async () => {
    const i18n = (await import('@/i18n')).default;
    try {
      metaApi.getMetaChannelSettings.mockResolvedValueOnce(
        makeSettings({
          overrides: {
            automation_mode: 'DRAFT',
            confidence_threshold: 80,
            greeting: { enabled: false, custom_text: '' },
          },
        }),
      );
      renderDetail();
      await screen.findByTestId('channel-effective-mode');
      fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
      const textarea = await screen.findByPlaceholderText('Optional greeting text (max 500 characters)');
      fireEvent.change(textarea, { target: { value: 'KEEP ACROSS LOCALES' } });

      await act(async () => {
        await i18n.changeLanguage('bn');
      });
      expect(i18n.language).toBe('bn');
      expect(textarea).toHaveValue('KEEP ACROSS LOCALES');

      await act(async () => {
        await i18n.changeLanguage('en');
      });
      expect(textarea).toHaveValue('KEEP ACROSS LOCALES');
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });

  // Task 6 (e): a failed PATCH already keeps drafts + shows the error — pin
  // it: no success path may fire and the draft must stay intact for retry.
  it('retains drafts and shows an error (never a success) when the settings PATCH fails', async () => {
    metaApi.updateMetaChannelSettings.mockRejectedValue({
      type: 'CONFLICT',
      statusCode: 409,
      message: 'Only narrower modes are allowed.',
      timestamp: new Date().toISOString(),
    });
    metaApi.getMetaChannelSettings.mockResolvedValueOnce(
      makeSettings({
        overrides: {
          automation_mode: 'DRAFT',
          confidence_threshold: 80,
          greeting: { enabled: false, custom_text: '' },
        },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));

    const confidenceInput = document.querySelector('#channel-panel-ai input[type="number"]') as HTMLInputElement;
    fireEvent.change(confidenceInput, { target: { value: '95' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);

    await waitFor(() => {
      expect(screen.getAllByRole('alert').some((el) => el.textContent?.includes('Only narrower modes are allowed.'))).toBe(true);
    });
    // The draft stays for a retry, and no success toast is claimed.
    expect(confidenceInput).toHaveValue(95);
    expect(toast.success).not.toHaveBeenCalled();
  });

  // Task 6 (g): house dirty-navigation pattern (PoliciesTab / DeliverySettings
  // precedent): the beforeunload guard is attached iff an owner has live edits.
  it('attaches the unload guard only while a section draft is dirty', async () => {
    metaApi.getMetaChannelSettings.mockResolvedValueOnce(
      makeSettings({
        overrides: {
          automation_mode: 'DRAFT',
          confidence_threshold: 80,
          greeting: { enabled: false, custom_text: '' },
        },
      }),
    );
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    const textarea = await screen.findByPlaceholderText('Optional greeting text (max 500 characters)');
    fireEvent.change(textarea, { target: { value: 'dirty draft' } });
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  // Task 6 review (Important-2): the PATCH echo is RE-FETCHED canonical server
  // state (overrides merged + canonicalized in updateSettings, then
  // getSettings→serializeSettings) — it can legitimately differ from the
  // submitted draft. The saved section must adopt the echo (input shows the
  // server value, dirty state clears, the unload guard releases) while the
  // clean-only rule keeps protecting the OTHER sections afterwards.
  it('adopts a normalized PATCH echo for the saved section and stays seedable afterwards', async () => {
    metaApi.getMetaChannelSettings
      .mockResolvedValueOnce(
        makeSettings({
          overrides: {
            automation_mode: 'DRAFT',
            confidence_threshold: 80,
            greeting: { enabled: false, custom_text: '' },
          },
        }),
      )
      // Later legitimate refetch — must re-seed normally once clean.
      .mockResolvedValueOnce(
        makeSettings({
          overrides: {
            automation_mode: 'DRAFT',
            confidence_threshold: 60,
            greeting: { enabled: false, custom_text: '' },
          },
        }),
      );
    metaApi.updateMetaChannelSettings.mockImplementation((_id: string, patch: Record<string, unknown>) => {
      const ov = (patch.overrides ?? {}) as Record<string, unknown>;
      // The server CANONICALIZES the submitted confidence (submitted 95 →
      // persisted/echoed 70 — e.g. clamped to a business-side bound).
      return Promise.resolve(
        makeSettings({
          overrides: {
            ...ov,
            confidence_threshold: 'confidence_threshold' in ov ? 70 : undefined,
          },
        }),
      );
    });
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    const confidenceInput = document.querySelector('#channel-panel-ai input[type="number"]') as HTMLInputElement;
    expect(confidenceInput).toHaveValue(80);

    fireEvent.change(confidenceInput, { target: { value: '95' } });
    // Dirty: the guard is attached.
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);

    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    // The input shows the ECHO value, not the submitted draft.
    await waitFor(() => expect(confidenceInput).toHaveValue(70));
    // The section is CLEAN again: the unload guard released.
    const afterSave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterSave);
    expect(afterSave.defaultPrevented).toBe(false);

    // A later refetch (SSE-style) re-seeds normally.
    await act(async () => {
      await lastClient!.invalidateQueries({ queryKey: ['channel-settings', 'c1'] });
    });
    await waitFor(() => expect(confidenceInput).toHaveValue(60));
  });

  // Task 6 review Minor (b): the full-re-seed-on-channel-change branch —
  // navigating to another Page must CLEAR pending drafts, not carry them over.
  it('clears dirty drafts and fully re-seeds when navigating to a different channel', async () => {
    const channel2: MetaChannel = { ...channel, id: 'c2', displayName: 'Page Two' };
    metaApi.listMetaChannels.mockResolvedValue([channel, channel2]);
    const settings2 = makeSettings({
      purposeLabel: 'Support inbox',
      overrides: {
        automation_mode: 'DRAFT',
        confidence_threshold: 55,
        greeting: { enabled: true, custom_text: 'Hello from two' },
      },
      effective: {
        ...makeSettings().effective,
        confidence_threshold: 55,
        greeting: { enabled: true, custom_text: 'Hello from two' },
      },
    });
    metaApi.getMetaChannelSettings.mockImplementation((id: string) =>
      Promise.resolve(
        id === 'c2'
          ? settings2
          : makeSettings({
              overrides: {
                automation_mode: 'DRAFT',
                confidence_threshold: 80,
                greeting: { enabled: false, custom_text: '' },
              },
            }),
      ),
    );
    const { router } = renderDetailRouted();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    const textarea = await screen.findByPlaceholderText('Optional greeting text (max 500 characters)');
    fireEvent.change(textarea, { target: { value: 'STALE C1 DRAFT' } });

    act(() => {
      router.navigate('/manage-shop/channels/c2');
    });

    // The header follows the new Page and the AI drafts show ITS server copy —
    // the stale c1 edit is gone (full re-seed). Fresh queries: the loading
    // gate during the param-change unmounts/remounts the tab content.
    expect(await screen.findByRole('heading', { level: 1, name: 'Page Two' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'AI behavior' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'AI behavior' }));
    const ta2 = await screen.findByPlaceholderText('Optional greeting text (max 500 characters)');
    expect(ta2).toHaveValue('Hello from two');
    const confidenceInput = document.querySelector('#channel-panel-ai input[type="number"]') as HTMLInputElement;
    expect(confidenceInput).toHaveValue(55);
  });

  // Final review (finding-2): the purpose-label save must mirror the
  // PATCH-echo re-seed — the draft adopts the PERSISTED (trimmed) value and
  // seedRef advances with it, so the unload guard releases deterministically
  // (no waiting on SSE) and a later legitimate refetch re-seeds instead of
  // being suppressed by a draft that can never equal the stale seed again.
  it('purpose-label save adopts the trimmed value, releases the guard, and stays seedable', async () => {
    metaApi.getMetaChannelSettings
      .mockResolvedValueOnce(makeSettings())
      // Later SSE-style refetch after the save — must re-seed, not be suppressed.
      .mockResolvedValueOnce(makeSettings({ purposeLabel: 'yo' }));
    renderDetail();
    await screen.findByTestId('channel-effective-mode');
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));
    const input = await screen.findByLabelText('Purpose label', { selector: 'input' });
    expect(input).toHaveValue('');

    fireEvent.change(input, { target: { value: ' hi ' } });
    // Dirty: the guard is attached.
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);

    await act(async () => {
      // The purpose card's <label> wraps both controls, so the button's
      // accessible name is the whole label text ("Purpose label <draft> Save").
      fireEvent.click(screen.getByRole('button', { name: /^Purpose label/ }));
    });

    // The draft becomes the PERSISTED trimmed value and the guard is released
    // immediately — no SSE round-trip required.
    await waitFor(() => expect(input).toHaveValue('hi'));
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    // Future suppression is gone: the later refetch re-seeds the section.
    await act(async () => {
      await lastClient!.invalidateQueries({ queryKey: ['channel-settings', 'c1'] });
    });
    await waitFor(() => expect(input).toHaveValue('yo'));
  });
});