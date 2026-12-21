/**
 * Chat consolidation (A5) + Task 7 (C): the Business settings hub no longer
 * surfaces chat affordances (seven tiles, zero chat links) and the old static
 * "Shopping page" link is now the stateful Storefront setup CARD. With no
 * entitlement context at all (the default mock here) the card degrades to a
 * passive tile, so the hub still renders seven links — but the storefront tile
 * reads "Storefront setup", never "Shopping page". The card's full state
 * matrix lives in storefront/__tests__/StorefrontSetupCard.test.tsx; here the
 * load-bearing pins are: independence (a slow manage read never removes the
 * other six tiles) and the absence of any management WRITE from hub render.
 * Absence pins are intentional regression guards. Real i18n (house convention).
 */
import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SettingsHub from '../SettingsHub';
import { queryClient } from '@/app/lib/queryClient';

const h = vi.hoisted(() => ({
  entitled: vi.fn<() => boolean>(() => false),
  getManage: vi.fn(),
  shop: vi.fn<() => { id: string; role?: string } | undefined>(() => ({ id: 'shop-1', role: 'owner' })),
}));

vi.mock('../shell/useStorefrontEntitlement', () => ({ useStorefrontEntitlement: () => h.entitled() }));
vi.mock('@/api/domains/storefront', () => ({ getStorefrontManage: () => h.getManage() }));
vi.mock('@/app/lib/auth', () => ({ authService: { getCurrentShop: () => h.shop() } }));

async function renderHub() {
  render(
    <MemoryRouter initialEntries={['/manage-shop']}>
      <SettingsHub />
    </MemoryRouter>,
  );
  return screen.findByRole('link', { name: /Business Info/ });
}

beforeEach(() => {
  queryClient.clear();
  h.entitled.mockReset().mockReturnValue(false);
  h.getManage.mockReset();
  h.shop.mockReset().mockReturnValue({ id: 'shop-1', role: 'owner' });
});

describe('SettingsHub after chat consolidation', () => {
  it('renders exactly seven tiles with no chat destinations', async () => {
    await renderHub();
    const tiles = screen.getAllByRole('link');
    expect(tiles).toHaveLength(7);
    const hrefs = tiles.map((tile) => tile.getAttribute('href'));
    expect(hrefs).toEqual(expect.arrayContaining([
      '/manage-shop/business-info',
      '/manage-shop/delivery-settings',
      '/manage-shop/payment-settings',
      '/manage-shop/storefront',
      '/manage-shop/notifications',
      '/manage-shop/faqs',
      '/subscription',
    ]));
  });

  it('carries NO link to /manage-shop/channels or /manage-shop/automation', async () => {
    await renderHub();
    expect(document.querySelector('a[href="/manage-shop/channels"]')).toBeNull();
    expect(document.querySelector('a[href="/manage-shop/automation"]')).toBeNull();
  });

  it('replaces the static shopping-page tile with the passive Storefront setup tile when not entitled', async () => {
    await renderHub();
    expect(screen.getByRole('link', { name: /Storefront setup/ })).toBeInTheDocument();
    expect(screen.queryByText(/Shopping page/)).toBeNull();
    // Passive: no management read is issued for an unentitled shop.
    expect(h.getManage).not.toHaveBeenCalled();
  });

  it('renders the card state for an entitled owner without disturbing the other tiles', async () => {
    h.entitled.mockReturnValue(true);
    h.getManage.mockReturnValue(new Promise(() => {})); // slow read, never settles
    await renderHub();

    // The six static tiles are fully present while the card is loading.
    expect(screen.getByRole('link', { name: /Business Info/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Delivery Settings/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Payment Settings/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Notifications/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /FAQs/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Subscription/ })).toBeInTheDocument();
    expect(screen.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'loading');
  });

  it('hub render performs no storefront write', async () => {
    h.entitled.mockReturnValue(true);
    h.getManage.mockResolvedValue(null);
    await renderHub();
    await screen.findByText('Set up storefront');
    await waitFor(() => expect(h.getManage).toHaveBeenCalledTimes(1));
    // The domain mock exposes ONLY the read — a write attempt would be a
    // module error; this pin documents the S08 intent and the label target.
    expect(screen.getByRole('link', { name: 'Set up storefront' })).toHaveAttribute('href', '/manage-shop/storefront');
  });
});
