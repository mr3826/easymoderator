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
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import BusinessDefaultsSummaryCard from '../BusinessDefaultsSummaryCard';
import i18n from '@/i18n';

const shopApi = vi.hoisted(() => ({ getShopAISettings: vi.fn() }));
vi.mock('@/api/domains/shop', () => shopApi);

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
});
