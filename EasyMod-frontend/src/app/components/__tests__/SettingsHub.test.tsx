/**
 * Chat-storefront consolidation (Task 3, A5): the Business settings hub no
 * longer surfaces chat affordances. Channels + AI automation moved to their own
 * rail group ("Chat Settings"), so the hub must render SEVEN tiles with NO
 * /manage-shop/channels or /manage-shop/automation links anywhere — the hub is
 * profile, delivery, payment, storefront, notifications, FAQs and subscription.
 * The storefront tile stays (Task 7 replaces its affordance, not this suite).
 * Absence pins are intentional regression guards: a chat tile creeping back into
 * the hub must fail here, not quietly. Real i18n en (house convention).
 */
import '@testing-library/jest-dom';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SettingsHub from '../SettingsHub';

async function renderHub() {
  render(
    <MemoryRouter initialEntries={['/manage-shop']}>
      <SettingsHub />
    </MemoryRouter>,
  );
  return screen.findByRole('link', { name: /Business Info/ });
}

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

  it('keeps the storefront tile', async () => {
    await renderHub();
    expect(screen.getByRole('link', { name: /Shopping page/ })).toBeInTheDocument();
  });
});
