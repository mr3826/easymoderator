import '@testing-library/jest-dom';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import BusinessAutomationDefaults from './BusinessAutomationDefaults';

// Task 6 (d): the mock keeps a switchable language so a changeLanguage
// round-trip (en → bn → en) plus a parent re-render is testable without the
// real i18next singleton. Default stays 'en', so every existing assertion
// reads the same copy it always did.
const { testI18n } = vi.hoisted(() => {
  let language = 'en';
  return {
    testI18n: {
      get language() {
        return language;
      },
      changeLanguage: (next: string) => {
        language = next;
        return Promise.resolve();
      },
    },
  };
});

// Resolve real English from en.json (bn.json while switched) so assertions
// verify the actual copy, including the claim-registry text rendered through
// <Claim>.
vi.mock('react-i18next', async () => {
  const en = (await import('@/i18n/locales/en.json')).default as Record<string, any>;
  const bn = (await import('@/i18n/locales/bn.json')).default as Record<string, any>;
  const lookup = (root: Record<string, any>, key: string) =>
    key.split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), root);
  const t = (key: string, opts?: any) => {
    const v = lookup(testI18n.language === 'bn' ? bn : en, key) ?? lookup(en, key);
    if (typeof v !== 'string') return typeof opts === 'string' ? opts : key;
    if (opts && typeof opts === 'object') {
      return Object.entries(opts).reduce(
        (s, [k, val]) => s.replace(new RegExp(`{{\\s*${k}\\s*}}`, 'g'), String(val)),
        v,
      );
    }
    return v;
  };
  return {
    useTranslation: () => ({
      t,
      i18n: { get language() { return testI18n.language; }, changeLanguage: testI18n.changeLanguage },
    }),
  };
});

const { mockGetShopAISettings, mockUpdateShopAISettings, mockGetTelegramStatus, mockGetCurrentShop, mockGetCurrentShopId } = vi.hoisted(() => ({
  mockGetShopAISettings: vi.fn(),
  mockUpdateShopAISettings: vi.fn(),
  mockGetTelegramStatus: vi.fn(),
  mockGetCurrentShop: vi.fn(),
  mockGetCurrentShopId: vi.fn(),
}));

vi.mock('@/api', () => ({
  apiClient: {
    getShopAISettings: mockGetShopAISettings,
    updateShopAISettings: mockUpdateShopAISettings,
    getTelegramNotificationStatus: mockGetTelegramStatus,
  },
}));

vi.mock('@/app/lib/auth', () => ({
  authService: {
    getCurrentShop: mockGetCurrentShop,
    getCurrentShopId: mockGetCurrentShopId,
  },
}));

// Task 6 review (Important-1): the page mounts useChannelSettingsSSE with a
// reconcile callback. Capture the handlers (same pattern as
// useChannelSettingsSSE.test) so tests can fire real shop-scoped events.
const sseHandlers = vi.hoisted(() => new Map<string, (data?: any) => void>());
vi.mock('@/api/sse-client', () => ({
  createSSEClient: () => {
    const client = {
      on: (event: string, handler: (data?: any) => void) => {
        sseHandlers.set(event, handler);
        return client;
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    return client;
  },
}));

// Billing standing read (overdue authority): controlled per test; clear by
// default. The component combines it with the subscription tri-state — an
// overdue-specific sentence may only render when BOTH prove it.
const { mockUseBillingStanding } = vi.hoisted(() => ({ mockUseBillingStanding: vi.fn() }));
vi.mock('@/api/domains/billingStanding', () => ({
  useBillingStanding: mockUseBillingStanding,
  billingStandingQueryKey: (shopId: string | null) => ['billing-standing', shopId],
  BILLING_STANDING_ROOT_KEY: ['billing-standing'],
}));

vi.mock('@/api/domains/commercialContract', () => {
  const decision = (claimId: string, textKey: string) => ({
    claimId,
    available: false,
    render: 'fallback' as const,
    textKey,
    locale: 'en' as const,
    surface: 'subscription' as const,
    scope: { claimedProviders: null, verifiedProviders: null, match: false, text: null },
    interpolation: {},
    mode: 'shadow' as const,
    predicate: {
      code_present: true,
      merchant_enabled: false,
      production_verified: false,
      deprecated: false,
      internal_only: false,
      scope_match: false,
    },
    wouldBlock: false,
    contractVersion: '1.0.0',
    registryHash: 'hash',
  });
  return {
    useClaimDecisions: () => ({
      data: {
        surface: 'subscription',
        locale: 'en',
        contractVersion: '1.0.0',
        registryHash: 'hash',
        decisions: [
          decision('billing.overdue_policy', 'claims.billing.overdue_policy.en'),
          decision('ai.draft_reply', 'claims.ai.draft_reply.fallback.en'),
          decision('ai.auto_reply', 'claims.ai.auto_reply.fallback.en'),
        ],
      },
      isLoading: false,
      error: null,
    }),
  };
});

// Harness-only: the fixed mock set is extended for the guardrails kit
// (PageHeader breadcrumb, EmButton spinner, all six SignalBadge icons — the
// icon record is built at module load). Assertions are unchanged.
vi.mock('lucide-react', () => ({
  ArrowLeft: () => null,
  CircleIcon: () => null,
  Plus: () => null,
  X: () => null,
  ChevronDown: () => null,
  ChevronUp: () => null,
  ChevronRight: () => null,
  Loader2: () => null,
  CheckCircle2: () => null,
  TriangleAlert: () => null,
  Eye: () => null,
  OctagonX: () => null,
  BadgeCheck: () => null,
  Clock4: () => null,
}));

// The emergency stop card is a react-query consumer with its own dedicated
// suite (channels/__tests__/EmergencyStopCard.test.tsx). Mock it here so the
// page test stays focused on hosting the defaults form + the slot. Task 6 (B2)
// adds the card→page `onChanged` callback; the mock surfaces it as a button so
// page tests can exercise the sync without duplicating the card's mutation
// suite.
vi.mock('./channels/EmergencyStopCard', () => ({
  default: ({ onChanged }: { onChanged?: () => void }) => (
    <div data-testid="emergency-stop-card-mock">
      <button type="button" data-testid="mock-card-stop-changed" onClick={() => onChanged?.()}>
        mock card settle
      </button>
    </div>
  ),
}));

const mockAISettings = {
  automation_mode: 'DRAFT',
  confidence_threshold: 75,
  auto_reply_enabled: false,
  max_auto_order_value: 5000,
  ask_email: false,
  primary_language: 'mixed',
  required_fields: {
    customer_name: true,
    mobile_number: true,
    delivery_address: true,
    payment_method: true,
    email_address: false,
    special_instructions: false,
  },
  handoff_settings: {
    trigger_keywords: ['complain', 'problem'],
    notification_channel: 'in_app',
    cooldown_minutes: 30,
  },
};

const STANDING = (overdue: boolean) => ({
  overdue, contractVersion: '1.0.0', dueDays: 7,
  payUrl: 'https://app.easymoderator.test/subscription', claimId: 'billing.overdue_policy',
});

// Task 6 (B2): the page mounts useChannelSettingsSSE (a react-query consumer),
// so the harness provides a QueryClient — the shopId mock yields null and the
// hook stays inert; the provider only satisfies the context.
const pageTree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <MemoryRouter>
      <BusinessAutomationDefaults />
    </MemoryRouter>
  </QueryClientProvider>
);

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { client, ...render(pageTree(client)) };
};

describe('BusinessAutomationDefaults', () => {
  beforeEach(() => {
    testI18n.changeLanguage('en');
    sseHandlers.clear();
    // The SSE hook only wires listeners when a shop id exists AND EventSource
    // is defined (same guard the hook documents). Stub both so the reconcile
    // wiring is exercised in every test of this file.
    vi.stubGlobal('EventSource', class {
      close() {}
      addEventListener() {}
    });
    mockGetShopAISettings.mockReset().mockResolvedValue(mockAISettings);
    mockGetTelegramStatus.mockReset().mockResolvedValue({ status: 'connected', connected: true });
    mockUpdateShopAISettings.mockReset().mockResolvedValue(mockAISettings);
    mockGetCurrentShop.mockReset().mockReturnValue({ role: 'owner' });
    mockGetCurrentShopId.mockReset().mockReturnValue('shop-1');
    mockUseBillingStanding.mockReset().mockReturnValue({ data: STANDING(false), isPending: false, isError: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hosts the existing reply-settings form (ai-reply-mode kept)', async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId('ai-reply-mode')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-reply-mode-draft')).toHaveAttribute('aria-checked', 'true');
  });

  it('mounts the emergency stop card into the slot', async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId('emergency-stop-slot')).toBeInTheDocument();
    });
    expect(screen.getByTestId('emergency-stop-card-mock')).toBeInTheDocument();
  });

  it('renders the billing standing copy from the claim registry', async () => {
    renderPage();

    await waitFor(() => {
      expect(
        screen.getByText(/If a bill is overdue, new courier bookings are blocked/i),
      ).toBeInTheDocument();
    });
  });

  it('renders no pause/unknown notice for an active subscription (verified clear)', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_active: true, billing_ai_state: 'active' });
    renderPage();

    await screen.findByText(/If a bill is overdue, new courier bookings are blocked/i);
    expect(screen.queryByTestId('automation-billing-paused')).toBeNull();
    expect(screen.queryByTestId('automation-billing-unknown')).toBeNull();
  });

  it('overdue-specific copy needs BOTH a blocked subscription AND verified overdue standing', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false });
    mockUseBillingStanding.mockReturnValue({ data: STANDING(true), isPending: false, isError: false });
    renderPage();

    const notice = await screen.findByTestId('automation-billing-paused');
    expect(notice).toHaveAttribute('data-overdue', 'true');
    expect(notice).toHaveTextContent(/paused while billing is overdue/i);
  });

  it('a blocked subscription WITHOUT verified overdue renders accurate non-payment copy', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false });
    renderPage();

    const notice = await screen.findByTestId('automation-billing-paused');
    expect(notice).toHaveAttribute('data-overdue', 'false');
    expect(notice).toHaveTextContent(/paused for this shop's subscription state/i);
    expect(notice).not.toHaveTextContent(/overdue/i);
  });

  it('a blocked subscription with an unreadable standing never claims overdue either', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false });
    mockUseBillingStanding.mockReturnValue({ data: undefined, isPending: false, isError: true });
    renderPage();

    const notice = await screen.findByTestId('automation-billing-paused');
    expect(notice).toHaveAttribute('data-overdue', 'false');
    expect(notice).not.toHaveTextContent(/overdue/i);
  });

  it('an unknown subscription state renders neutral copy, not paused and not active', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_state: 'unknown', billing_ai_active: false });
    renderPage();

    const notice = await screen.findByTestId('automation-billing-unknown');
    expect(notice).toHaveTextContent(/could not be verified right now/i);
    expect(notice).not.toHaveTextContent(/overdue/i);
    expect(screen.queryByTestId('automation-billing-paused')).toBeNull();
  });

  it('legacy payloads (no billing_ai_state) with billing_ai_active false resolve to unknown, never a billing cause', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_active: false });
    renderPage();

    const notice = await screen.findByTestId('automation-billing-unknown');
    expect(notice).not.toHaveTextContent(/overdue/i);
    expect(screen.queryByTestId('automation-billing-paused')).toBeNull();
  });

  it('keeps the known billing_ai_state when the PUT echo omits it', async () => {
    mockGetShopAISettings.mockResolvedValue({ ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false });
    mockUseBillingStanding.mockReturnValue({ data: STANDING(true), isPending: false, isError: false });
    let resolvePut: (value: unknown) => void = () => undefined;
    mockUpdateShopAISettings.mockReturnValue(
      new Promise((resolve) => { resolvePut = resolve; }),
    );
    renderPage();
    await screen.findByTestId('automation-billing-paused');

    fireEvent.click(screen.getByTestId('ai-reply-mode-auto'));
    fireEvent.click(screen.getByRole('button', { name: /Save Reply Settings/i }));
    await waitFor(() => expect(mockUpdateShopAISettings).toHaveBeenCalledTimes(1));
    // The PUT response mirrors the saved settings WITHOUT the billing fields.
    resolvePut({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Merging the prior known state keeps the notice honest after save.
    expect(screen.getByTestId('automation-billing-paused')).toHaveAttribute('data-overdue', 'true');
  });

  // Task 5 (B3): the PUT echo is not the persisted truth — it omits the
  // billing fields and can lag the server's final state. After a successful
  // save the page must RE-READ GET /shop/ai-settings and adopt the server copy.
  it('re-reads the persisted settings after a successful save and adopts the server copy', async () => {
    const loaded = { ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false };
    const persisted = { ...loaded, automation_mode: 'AUTO', auto_reply_enabled: true };
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce(loaded) // mount load
      .mockResolvedValueOnce(persisted); // post-save re-read
    mockUseBillingStanding.mockReturnValue({ data: STANDING(true), isPending: false, isError: false });
    // The echo mirrors the saved mode but carries NO billing fields.
    mockUpdateShopAISettings.mockResolvedValue({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true });
    renderPage();
    await screen.findByTestId('automation-billing-paused');

    fireEvent.click(screen.getByTestId('ai-reply-mode-auto'));
    fireEvent.click(screen.getByRole('button', { name: /Save Reply Settings/i }));
    await waitFor(() => expect(mockUpdateShopAISettings).toHaveBeenCalledTimes(1));

    // The pill reads the RE-READ server copy, and the billing notice stays
    // honest (blocked + verified overdue) across the adoption.
    await waitFor(() => {
      expect(screen.getByText(/Mode: Automatic replies/i)).toBeInTheDocument();
    });
    expect(mockGetShopAISettings).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('automation-billing-paused')).toHaveAttribute('data-overdue', 'true');
  });

  // Task 5 review (Important-1): the echo and the re-read must DIFFER here —
  // a "fire the GET but render the echo" implementation would pass every
  // same-value test. The server copy (MANUAL + emergency stop active) is what
  // the page must adopt; the echo's false AUTO must never surface.
  it('renders the server re-read copy when it diverges from the PUT echo', async () => {
    const serverTruth = {
      ...mockAISettings,
      automation_mode: 'MANUAL',
      auto_reply_enabled: false,
      billing_ai_state: 'blocked',
      billing_ai_active: false,
      emergency_stop: {
        active: true,
        at: '2026-12-21T00:00:00.000Z',
        by: 'user-9',
        source: 'ops',
        prior_mode: 'AUTO',
      },
    };
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce({ ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false }) // mount load (no stop)
      .mockResolvedValueOnce(serverTruth); // post-save re-read: server is MANUAL, stop active
    mockUseBillingStanding.mockReturnValue({ data: STANDING(true), isPending: false, isError: false });
    // The echo claims the AUTO write landed and carries no billing/stop fields.
    mockUpdateShopAISettings.mockResolvedValue({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true });
    renderPage();
    await screen.findByTestId('automation-billing-paused');

    fireEvent.click(screen.getByTestId('ai-reply-mode-auto'));
    fireEvent.click(screen.getByRole('button', { name: /Save Reply Settings/i }));

    await waitFor(() => {
      expect(screen.getByText('Reply settings saved.')).toBeInTheDocument();
    });
    // Pill + state come from the server copy, not the echo: MANUAL, and the
    // emergency-stop notice/disabled fieldset the echo never mentioned appear.
    expect(screen.getByText(/Mode: Manual replies only/i)).toBeInTheDocument();
    expect(screen.getByTestId('automation-emergency-stop-notice')).toBeInTheDocument();
    expect(screen.getByTestId('automation-settings-fieldset')).toBeDisabled();
    // Billing tri-state stays honest across the adoption, and the write itself
    // still reads as successful.
    expect(screen.getByTestId('automation-billing-paused')).toHaveAttribute('data-overdue', 'true');
    expect(screen.queryByText(/refresh failed/i)).not.toBeInTheDocument();
    expect(mockGetShopAISettings).toHaveBeenCalledTimes(2);
  });

  // Task 5 (B3) fallback half: if the post-save re-read fails, the page keeps
  // the echo-adopted state (plus preserved billing fields) — a refresh failure
  // must never turn a successful write into a visible failure.
  it('keeps the echo-adopted state and billing fields when the post-save re-read fails', async () => {
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce({ ...mockAISettings, billing_ai_state: 'blocked', billing_ai_active: false })
      .mockRejectedValueOnce(new Error('refresh failed'));
    mockUseBillingStanding.mockReturnValue({ data: STANDING(true), isPending: false, isError: false });
    mockUpdateShopAISettings.mockResolvedValue({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true });
    renderPage();
    await screen.findByTestId('automation-billing-paused');

    fireEvent.click(screen.getByTestId('ai-reply-mode-auto'));
    fireEvent.click(screen.getByRole('button', { name: /Save Reply Settings/i }));

    await waitFor(() => {
      expect(screen.getByText('Reply settings saved.')).toBeInTheDocument();
    });
    expect(screen.queryByText(/refresh failed/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Mode: Automatic replies/i)).toBeInTheDocument();
    expect(screen.getByTestId('automation-billing-paused')).toHaveAttribute('data-overdue', 'true');
  });

  it('renders AUTO/DRAFT capability copy from the claim registry', async () => {
    renderPage();

    await waitFor(() => {
      expect(
        screen.getByText(/AI draft replies are implemented; production verification is pending/i),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/Automated AI replies have not been proven live/i),
      ).toBeInTheDocument();
    });
  });

  it('saves business defaults through updateShopAISettings', async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId('ai-reply-mode')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('ai-reply-mode-auto'));
    fireEvent.click(screen.getByRole('button', { name: /Save Reply Settings/i }));

    await waitFor(() => {
      expect(mockUpdateShopAISettings).toHaveBeenCalledWith(expect.objectContaining({
        automation_mode: 'AUTO',
        auto_reply_enabled: true,
      }));
    });
  });

  it('disables the automation form and explains why while the emergency stop is active', async () => {
    mockGetShopAISettings.mockResolvedValue({
      ...mockAISettings,
      emergency_stop: {
        active: true,
        at: '2026-11-15T00:00:00.000Z',
        by: 'user-1',
        source: 'merchant',
        prior_mode: 'DRAFT',
      },
    });
    renderPage();

    const notice = await screen.findByTestId('automation-emergency-stop-notice');
    expect(notice).toHaveTextContent(/locked to Manual until the emergency stop is resumed/i);
    expect(screen.getByTestId('automation-settings-fieldset')).toBeDisabled();
    // The stop card itself stays usable so the owner can resume.
    expect(screen.getByTestId('emergency-stop-card-mock')).toBeInTheDocument();
  });

  // Task 6 (B2): the stop card and the page must share ONE stop truth. When
  // the card's resume settles (onChanged), the page re-reads the server copy
  // LIVE — no remount, no stale disabled fieldset.
  it('resume via the stop card re-enables the editor without a remount', async () => {
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce({
        ...mockAISettings,
        automation_mode: 'MANUAL',
        emergency_stop: {
          active: true,
          at: '2026-12-20T00:00:00.000Z',
          by: 'user-1',
          source: 'merchant',
          prior_mode: 'DRAFT',
        },
      }) // mount load: stop active → fieldset disabled
      .mockResolvedValueOnce({
        ...mockAISettings,
        emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
      }); // card resume settles → page re-read: stop gone
    renderPage();

    const fieldset = await screen.findByTestId('automation-settings-fieldset');
    expect(fieldset).toBeDisabled();
    expect(screen.getByTestId('automation-emergency-stop-notice')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mock-card-stop-changed'));

    // waitFor: under load the fieldset attribute clears in the page re-render
    // while the form's clean-adoption effect flushes one render later.
    await waitFor(() => {
      expect(fieldset).not.toBeDisabled();
      expect(screen.queryByTestId('automation-emergency-stop-notice')).not.toBeInTheDocument();
      expect(screen.getByTestId('ai-reply-mode-draft')).toHaveAttribute('aria-checked', 'true');
    });
    // Same DOM node proves the form re-adopted server truth without remounting.
    expect(screen.getByTestId('automation-settings-fieldset')).toBe(fieldset);
    expect(mockGetShopAISettings).toHaveBeenCalledTimes(2);
  });

  // Task 6 (B2): engaging via the card writes the MANUAL belt server-side; the
  // page must show that truth — disabled editor, notice, MANUAL pill AND (a
  // clean editor) the MANUAL mode selected — after the card settles.
  it('engage via the stop card disables the editor and shows the MANUAL belt from the server copy', async () => {
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true })
      .mockResolvedValueOnce({
        ...mockAISettings,
        automation_mode: 'MANUAL',
        auto_reply_enabled: false,
        emergency_stop: {
          active: true,
          at: '2026-12-21T00:00:00.000Z',
          by: 'user-1',
          source: 'merchant',
          prior_mode: 'AUTO',
        },
      });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('ai-reply-mode-auto')).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByTestId('automation-settings-fieldset')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('mock-card-stop-changed'));

    // waitFor covers the adoption effect flushing one render after the page
    // state update that disables the fieldset.
    await waitFor(() => {
      expect(screen.getByTestId('automation-settings-fieldset')).toBeDisabled();
      expect(screen.getByTestId('automation-emergency-stop-notice')).toBeInTheDocument();
      expect(screen.getByText(/Mode: Manual replies only/i)).toBeInTheDocument();
      // A clean editor adopts the server's MANUAL belt.
      expect(screen.getByTestId('ai-reply-mode-manual')).toHaveAttribute('aria-checked', 'true');
    });
    expect(mockGetShopAISettings).toHaveBeenCalledTimes(2);
  });

  // Task 6 (B2) dirty half: a live merchant edit must survive the re-read —
  // only the stop-derived state (disabling, pill, notice) follows the server.
  it('an incoming stop keeps dirty editor fields untouched while the stop state follows the server', async () => {
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true })
      .mockResolvedValueOnce({
        ...mockAISettings,
        automation_mode: 'MANUAL',
        auto_reply_enabled: false,
        emergency_stop: {
          active: true,
          at: '2026-12-21T00:00:00.000Z',
          by: 'user-1',
          source: 'merchant',
          prior_mode: 'AUTO',
        },
      });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('ai-reply-mode')).toBeInTheDocument());

    fireEvent.change(screen.getByRole('slider'), { target: { value: '95' } }); // dirty edit
    fireEvent.click(screen.getByTestId('mock-card-stop-changed'));

    await waitFor(() => expect(screen.getByTestId('automation-settings-fieldset')).toBeDisabled());
    // The dirty field survives…
    expect(screen.getByText('95%')).toBeInTheDocument();
    expect(screen.getByTestId('ai-reply-mode-auto')).toHaveAttribute('aria-checked', 'true');
    // …while the server truth shows through the page-level state.
    expect(screen.getByText(/Mode: Manual replies only/i)).toBeInTheDocument();
    expect(screen.getByTestId('automation-emergency-stop-notice')).toBeInTheDocument();
  });

  // Task 6 review (Important-1): a stop engaged on ANOTHER tab reaches this
  // page through SSE only. The page must reconcile its local copy on
  // emergency_stop_changed without any card interaction — otherwise the
  // fieldset stays enabled against a stopped shop until a save 409s.
  it('SSE emergency_stop_changed reconciles the page without any card interaction', async () => {
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce(mockAISettings) // mount: no stop
      .mockResolvedValueOnce({
        ...mockAISettings,
        automation_mode: 'MANUAL',
        auto_reply_enabled: false,
        emergency_stop: {
          active: true,
          at: '2026-12-21T00:00:00.000Z',
          by: 'user-2',
          source: 'admin',
          prior_mode: 'DRAFT',
        },
      }); // the other tab's stop
    renderPage();
    await waitFor(() => expect(screen.getByTestId('automation-settings-fieldset')).not.toBeDisabled());
    expect(sseHandlers.has('emergency_stop_changed')).toBe(true);

    act(() => {
      sseHandlers.get('emergency_stop_changed')!({});
    });

    await waitFor(() => {
      expect(screen.getByTestId('automation-settings-fieldset')).toBeDisabled();
      expect(screen.getByTestId('automation-emergency-stop-notice')).toBeInTheDocument();
      expect(screen.getByTestId('ai-reply-mode-manual')).toHaveAttribute('aria-checked', 'true');
    });
    // The card mock was never clicked — this came from the SSE path alone.
    expect(mockGetShopAISettings).toHaveBeenCalledTimes(2);
  });

  // Important-1 ceiling half + dirty-safety: ai_reply_mode_changed follows the
  // server for the PAGE-level state (pill) while a dirty editor is untouched.
  it('SSE ai_reply_mode_changed updates the server-truth state but keeps a dirty draft', async () => {
    mockGetShopAISettings.mockReset();
    mockGetShopAISettings
      .mockResolvedValueOnce(mockAISettings) // mount: DRAFT ceiling
      .mockResolvedValueOnce({ ...mockAISettings, automation_mode: 'AUTO', auto_reply_enabled: true });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('ai-reply-mode')).toBeInTheDocument());
    fireEvent.change(screen.getByRole('slider'), { target: { value: '88' } }); // dirty edit

    act(() => {
      sseHandlers.get('ai_reply_mode_changed')!({});
    });

    await waitFor(() => {
      // The page-level pill follows the server ceiling…
      expect(screen.getByText(/Mode: Automatic replies/i)).toBeInTheDocument();
      // …while the merchant's dirty field survives untouched.
      expect(screen.getByText('88%')).toBeInTheDocument();
    });
  });

  // Scope pin: channel_settings_changed is NOT a shop-ceiling event — the page
  // must not fire a reconcile GET for it.
  it('channel_settings_changed does not trigger a shop-settings reconcile', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('ai-reply-mode')).toBeInTheDocument());
    expect(mockGetShopAISettings).toHaveBeenCalledTimes(1);

    act(() => {
      sseHandlers.get('channel_settings_changed')!({ channel_id: 'ch-9' });
    });

    expect(mockGetShopAISettings).toHaveBeenCalledTimes(1);
  });

  // Task 6 (d): a changeLanguage re-render must not lose dirty drafts.
  it('preserves dirty drafts across a changeLanguage round-trip (en → bn → en)', async () => {
    const view = renderPage();
    await waitFor(() => expect(screen.getByTestId('ai-reply-mode')).toBeInTheDocument());
    const textarea = screen.getByLabelText('First customer message reply');
    fireEvent.change(textarea, { target: { value: 'UNSAVED DRAFT TEXT' } });
    fireEvent.click(screen.getByTestId('ai-reply-mode-auto'));

    testI18n.changeLanguage('bn');
    view.rerender(pageTree(view.client));
    expect(screen.getByDisplayValue('UNSAVED DRAFT TEXT')).toBeInTheDocument();

    testI18n.changeLanguage('en');
    view.rerender(pageTree(view.client));
    expect(screen.getByDisplayValue('UNSAVED DRAFT TEXT')).toBeInTheDocument();
    expect(screen.getByTestId('ai-reply-mode-auto')).toHaveAttribute('aria-checked', 'true');
  });

  it('shows a read-only notice for non-owners and disables writes', async () => {
    mockGetCurrentShop.mockReturnValue({ role: 'manager' });
    renderPage();

    await waitFor(() => {
      expect(
        screen.getByText(/Only the shop owner can change automation defaults/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /Save Reply Settings/i })).toBeDisabled();
  });
});