/**
 * BusinessDefaultsSummaryCard (Task 4, A2): on the Chat Settings landing the
 * card is the "Reply defaults" destination, scoped "All Pages" — the merchant
 * reads it as the shop-wide reply defaults every connected Page starts from,
 * not as a third channel surface. Ceiling value + Edit href are pre-existing
 * contract (ADR-0013 §3) and stay pinned. No new fetch: the card keeps its
 * single ["shop-ai-settings"] query.
 */
import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import BusinessDefaultsSummaryCard from '../BusinessDefaultsSummaryCard';
import AISettingsForm from '../../AISettingsForm';
import { queryClient } from '@/app/lib/queryClient';
import type { ShopAISettings } from '@/api/types/dashboard';
import i18n from '@/i18n';

const shopApi = vi.hoisted(() => ({ getShopAISettings: vi.fn() }));
vi.mock('@/api/domains/shop', () => shopApi);

const baseSettings: ShopAISettings = {
  automation_mode: 'DRAFT',
  confidence_threshold: 75,
  auto_reply_enabled: false,
  max_auto_order_value: 5000,
  ask_email: false,
  primary_language: 'mixed',
  required_fields: {
    customer_name: true, mobile_number: true, delivery_address: true,
    payment_method: true, email_address: false, special_instructions: false,
  },
  handoff_settings: { trigger_keywords: ['complain'], notification_channel: 'in_app', cooldown_minutes: 30 },
};

const renderCard = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <BusinessDefaultsSummaryCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('BusinessDefaultsSummaryCard', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    shopApi.getShopAISettings.mockResolvedValue({
      automation_mode: 'AUTO',
      emergency_stop: { active: false, at: null, by: null, source: null, prior_mode: null },
    });
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('titles the destination "Reply defaults" with an "All Pages" scope label (EN)', async () => {
    renderCard();

    expect(await screen.findByRole('heading', { level: 2, name: 'Reply defaults' })).toBeInTheDocument();
    expect(screen.getByText('All Pages')).toBeInTheDocument();
    // Existing contract preserved: ceiling value from automation_mode and the
    // unchanged editor destination. (Text spans a nested span, so pin via
    // container toHaveTextContent, not findByText.)
    expect(await screen.findByTestId('business-defaults-summary')).toHaveTextContent(
      'Shop-wide limit: Automatic replies',
    );
    expect(screen.getByRole('link', { name: /Edit defaults/i })).toHaveAttribute(
      'href',
      '/manage-shop/automation',
    );
    expect(screen.getByTestId('business-defaults-summary')).toBeInTheDocument();
    // Raw-key leak guard (house style: no pin-regex substrings on signal copy).
    expect(screen.queryByText(/manageShop\.channels\./)).not.toBeInTheDocument();
  });

  it('renders the Bangla destination and scope labels (bn, real translation)', async () => {
    renderCard();
    await screen.findByRole('heading', { level: 2, name: 'Reply defaults' });

    await i18n.changeLanguage('bn');
    expect(
      await screen.findByRole('heading', { level: 2, name: 'রিপ্লাইয়ের ডিফল্ট সেটিংস' }),
    ).toBeInTheDocument();
    expect(screen.getByText('সব পেজ')).toBeInTheDocument();
    // bn must not fall back to English or leak keys.
    expect(screen.queryByRole('heading', { level: 2, name: 'Reply defaults' })).not.toBeInTheDocument();
    expect(screen.queryByText(/manageShop\.channels\./)).not.toBeInTheDocument();
  });

  /**
   * Task 5 (B1) stale-ceiling regression: a merchant saves AUTO on the
   * automation page; the ceiling card mounted elsewhere (same app-wide
   * queryClient singleton) must show AUTO immediately — not after the 5-minute
   * staleTime default. Pre-fix, the save flow invalidated only
   * ["conversations"], so ["shop-ai-settings"] kept serving the cached ceiling.
   */
  it('drops a stale cached ceiling as soon as the save flow invalidates shop-ai-settings', async () => {
    queryClient.clear();
    try {
      // Cache is seeded fresh (updatedAt = now) with the old DRAFT ceiling;
      // under the singleton's 5-min staleTime the card will NOT refetch on
      // mount — only an invalidation can refresh it.
      queryClient.setQueryData(['shop-ai-settings'], { automation_mode: 'DRAFT' });
      const onSave = vi.fn().mockResolvedValue({ ...baseSettings, automation_mode: 'AUTO', auto_reply_enabled: true });

      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <BusinessDefaultsSummaryCard />
            <AISettingsForm initialData={baseSettings} onSave={onSave} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      // Stale cached ceiling renders first (no refetch on mount).
      expect(await screen.findByTestId('business-defaults-summary')).toHaveTextContent(
        'Shop-wide limit: Drafts for review',
      );
      expect(shopApi.getShopAISettings).not.toHaveBeenCalled();

      fireEvent.change(screen.getByRole('slider'), { target: { value: '80' } });
      fireEvent.click(screen.getByRole('button', { name: /Save Reply Settings/i }));
      await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

      // The invalidation must refetch the mounted card without waiting for
      // staleTime: same provider tree, no re-render, cached ceiling is gone.
      await waitFor(() => {
        expect(screen.getByTestId('business-defaults-summary')).toHaveTextContent(
          'Shop-wide limit: Automatic replies',
        );
      });
      expect(shopApi.getShopAISettings).toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
  });
});
