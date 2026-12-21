/**
 * Task 7 (S08/S11): the Settings hub "Storefront setup" card state matrix.
 *
 * The card must derive its state from TWO authoritative reads only — the
 * boolean storefront entitlement (never re-implemented here) and the manage
 * record via react-query key ["storefront-manage", shopId] — and must never
 * manufacture availability:
 *  - ineligible / member / role-unknown → passive tile, ZERO manage calls;
 *  - loading → stable skeleton, no owner actions;
 *  - ANY manage read failure (403/404/429/timeout/malformed/success:false) →
 *    unavailable + retry, NEVER "Set up storefront"/"Create";
 *  - null → "Set up storefront" (navigates, creates nothing);
 *  - unpublished record → "Continue setup" + saved title;
 *  - published record → "Manage" + "View store" ONLY from a persisted slug
 *    matching the safe slug grammar (a bad slug gets repair, never a link).
 * Also pinned: concurrent cards deduplicate to ONE fetch, and a remount
 * (returning from the manager) refetches for freshness. Real i18n (house
 * convention), EN + BN copy assertions.
 */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import StorefrontSetupCard from '../StorefrontSetupCard';
import { queryClient } from '@/app/lib/queryClient';

const h = vi.hoisted(() => ({
  entitled: vi.fn<() => boolean>(() => true),
  getManage: vi.fn(),
  shop: vi.fn<() => { id: string; role?: string } | undefined>(() => ({ id: 'shop-1', role: 'owner' })),
}));

vi.mock('@/app/components/shell/useStorefrontEntitlement', () => ({
  useStorefrontEntitlement: () => h.entitled(),
}));
vi.mock('@/api/domains/storefront', () => ({
  getStorefrontManage: () => h.getManage(),
}));
vi.mock('@/app/lib/auth', () => ({
  authService: { getCurrentShop: () => h.shop() },
}));

function renderCard() {
  return render(
    <MemoryRouter initialEntries={['/manage-shop']}>
      <StorefrontSetupCard />
    </MemoryRouter>,
  );
}

const card = () => screen.getByTestId('storefront-setup-card');

beforeEach(() => {
  queryClient.clear();
  h.entitled.mockReset().mockReturnValue(true);
  h.getManage.mockReset();
  h.shop.mockReset().mockReturnValue({ id: 'shop-1', role: 'owner' });
});

afterEach(() => {
  cleanup();
  void i18n.changeLanguage('en');
});

describe('passive states: no management read at all', () => {
  it('renders a plain tile for a member and never calls getStorefrontManage', () => {
    h.shop.mockReturnValue({ id: 'shop-1', role: 'member' });
    renderCard();

    expect(screen.getByRole('link', { name: /Storefront setup/ })).toHaveAttribute('href', '/manage-shop/storefront');
    expect(h.getManage).not.toHaveBeenCalled();
  });

  it('renders a plain tile when the role is unknown and never calls getStorefrontManage', () => {
    h.shop.mockReturnValue({ id: 'shop-1' });
    renderCard();

    expect(card()).toHaveAttribute('data-state', 'passive');
    expect(h.getManage).not.toHaveBeenCalled();
  });

  it('renders a plain tile when the entitlement read is false (fail-closed hook) without calling manage', () => {
    h.entitled.mockReturnValue(false);
    renderCard();

    expect(screen.getByRole('link', { name: /Storefront setup/ })).toBeInTheDocument();
    expect(h.getManage).not.toHaveBeenCalled();
  });
});

describe('entitled owner: read lifecycle', () => {
  it('shows a stable skeleton while the manage read is pending and offers no actions', async () => {
    h.getManage.mockReturnValue(new Promise(() => {}));
    renderCard();

    await waitFor(() => expect(h.getManage).toHaveBeenCalledTimes(1));
    expect(card()).toHaveAttribute('data-state', 'loading');
    expect(card()).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('Set up storefront')).toBeNull();
    expect(screen.queryByText('Manage')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('deduplicates concurrent cards to a single fetch', async () => {
    let release: ((value: unknown) => void) | undefined;
    h.getManage.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    render(
      <MemoryRouter initialEntries={['/manage-shop']}>
        <StorefrontSetupCard />
        <StorefrontSetupCard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(h.getManage).toHaveBeenCalledTimes(1));
    act(() => { release?.(null); });
    await screen.findAllByText('Set up storefront');
    expect(h.getManage).toHaveBeenCalledTimes(1);
  });

  it('refetches on remount so returning from the manager shows fresh facts', async () => {
    h.getManage.mockResolvedValue(null);
    const view = renderCard();
    await screen.findByText('Set up storefront');
    expect(h.getManage).toHaveBeenCalledTimes(1);

    view.unmount();
    renderCard();
    await screen.findByText('Set up storefront');
    expect(h.getManage).toHaveBeenCalledTimes(2);
  });

  // Review Important-1 (brief checklist "stale-entitlement"): the passive gate
  // must be checked BEFORE any query state is rendered, so an entitlement that
  // lapses mid-flight cannot leave the tile stranded in loading/error, and a
  // shop that was never entitled must not keep an owner action from a race.
  it('drops to the passive tile when entitlement lapses while a read is in flight', async () => {
    h.getManage.mockReturnValue(new Promise(() => {}));
    const view = render(
      <MemoryRouter initialEntries={['/manage-shop']}>
        <StorefrontSetupCard />
      </MemoryRouter>,
    );
    await waitFor(() => expect(h.getManage).toHaveBeenCalledTimes(1));
    expect(view.getByTestId('storefront-setup-card')).toHaveAttribute('data-state', 'loading');

    h.entitled.mockReturnValue(false);
    view.rerender(
      <MemoryRouter initialEntries={['/manage-shop']}>
        <StorefrontSetupCard />
      </MemoryRouter>,
    );

    const tile = view.getByTestId('storefront-setup-card');
    expect(tile).toHaveAttribute('data-state', 'passive');
    expect(tile).toHaveAttribute('href', '/manage-shop/storefront');
    // No error state, no owner actions, and the in-flight read is neither
    // re-issued nor duplicated by the flip.
    expect(screen.queryByText('Storefront status unavailable')).toBeNull();
    expect(screen.queryByText('Set up storefront')).toBeNull();
    expect(screen.queryByText('Continue setup')).toBeNull();
    expect(view.queryByRole('button')).toBeNull();
    expect(h.getManage).toHaveBeenCalledTimes(1);
  });
});

// Review Important-2: mirror half of the e2e return-to-card pin (which covers
// unpublished→published only). A cached published record must NOT survive a
// manager-side unpublish: the remount refetch (staleTime 0) has to flip the
// card back to "Continue setup" with the View store link gone.
describe('publish-state flips across remount', () => {
  it('published record that was unpublished meanwhile re-renders as unpublished on remount', async () => {
    h.getManage.mockResolvedValue({
      slug: 'night-live', title: 'Night Live', is_published: true, published_at: '2026-12-01T00:00:00Z',
    });
    renderCard();
    await screen.findByRole('link', { name: 'View store' });
    expect(card()).toHaveAttribute('data-state', 'published');

    // Manager-side truth changed: the page is unpublished now.
    h.getManage.mockResolvedValue({ slug: 'night-live', title: 'Night Live', is_published: false });

    cleanup();
    renderCard();
    await screen.findByRole('link', { name: 'Continue setup' });
    expect(card()).toHaveAttribute('data-state', 'unpublished');
    expect(screen.queryByRole('link', { name: 'View store' })).toBeNull();
    expect(screen.getByText('Night Live')).toBeInTheDocument();
    expect(h.getManage).toHaveBeenCalledTimes(2);
  });

  it('unpublished record that got published meanwhile re-renders as published on remount', async () => {
    h.getManage.mockResolvedValue({ slug: 'night-live', title: 'Night Live', is_published: false });
    renderCard();
    await screen.findByRole('link', { name: 'Continue setup' });
    expect(screen.queryByRole('link', { name: 'View store' })).toBeNull();

    h.getManage.mockResolvedValue({
      slug: 'night-live', title: 'Night Live', is_published: true, published_at: '2026-12-01T00:00:00Z',
    });

    cleanup();
    renderCard();
    await screen.findByRole('link', { name: 'View store' });
    expect(card()).toHaveAttribute('data-state', 'published');
    expect(screen.getByRole('link', { name: 'View store' })).toHaveAttribute('href', '/store/night-live');
    expect(h.getManage).toHaveBeenCalledTimes(2);
  });
});

describe('manage read failure: unavailable + retry, NEVER create', () => {
  const failures: Array<[string, () => Promise<unknown>]> = [
    ['403 forbidden', () => Promise.reject(Object.assign(new Error('Forbidden'), { statusCode: 403 }))],
    ['404 not found', () => Promise.reject(Object.assign(new Error('Missing'), { statusCode: 404 }))],
    ['429 rate limit', () => Promise.reject(Object.assign(new Error('Rate limited'), { statusCode: 429 }))],
    ['timeout', () => Promise.reject(new Error('Network timeout'))],
    ['malformed response', () => Promise.reject(new Error('Malformed storefront response'))],
    ['success:false envelope', () => Promise.reject(new Error('Storefront envelope failure'))],
  ];

  it.each(failures)('%s renders the unavailable state without any create affordance', async (_label, rejecter) => {
    h.getManage.mockImplementation(rejecter);
    renderCard();

    await waitFor(() => expect(card()).toHaveAttribute('data-state', 'error'));
    expect(screen.getByText('Storefront status unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    // The failure must never masquerade as an empty store (S11 negative control).
    expect(screen.queryByText('Set up storefront')).toBeNull();
    expect(screen.queryByText(/Create/)).toBeNull();
    // A failed read must not be cached as a fact: retrying re-issues the read.
    h.getManage.mockResolvedValueOnce({ slug: 'night-live', title: 'Night Live', is_published: false });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Continue setup');
    expect(h.getManage).toHaveBeenCalledTimes(2);
  });
});

describe('record states', () => {
  it('null record offers "Set up storefront" pointing at the manager and creates nothing', async () => {
    h.getManage.mockResolvedValue(null);
    renderCard();

    const action = await screen.findByRole('link', { name: 'Set up storefront' });
    expect(action).toHaveAttribute('href', '/manage-shop/storefront');
    expect(card()).toHaveAttribute('data-state', 'none');
    expect(screen.getByText('Storefront setup')).toBeInTheDocument();
  });

  it('unpublished record shows "Continue setup" with the saved title', async () => {
    h.getManage.mockResolvedValue({ slug: 'night-live', title: 'Night Live', is_published: false });
    renderCard();

    expect(await screen.findByRole('link', { name: 'Continue setup' })).toHaveAttribute('href', '/manage-shop/storefront');
    expect(screen.getByText('Night Live')).toBeInTheDocument();
    expect(screen.queryByText('View store')).toBeNull();
    expect(card()).toHaveAttribute('data-state', 'unpublished');
  });

  it('published record shows "Manage" + "View store" built ONLY from the safe persisted slug', async () => {
    h.getManage.mockResolvedValue({ slug: 'night-live', title: 'Night Live', is_published: true, published_at: '2026-12-01T00:00:00Z' });
    renderCard();

    expect(await screen.findByRole('link', { name: 'Manage' })).toHaveAttribute('href', '/manage-shop/storefront');
    const view = screen.getByRole('link', { name: 'View store' });
    expect(view).toHaveAttribute('href', '/store/night-live');
    expect(card()).toHaveAttribute('data-state', 'published');
  });

  it.each([
    ['uppercase + spaces', 'Bad Slug'],
    ['leading hyphen', '-night'],
    ['trailing hyphen', 'night-'],
    ['path traversal', '../store'],
  ])('published record with a bad persisted slug (%s) never renders a View store link', async (_label, slug) => {
    h.getManage.mockResolvedValue({ slug, title: 'Night Live', is_published: true });
    renderCard();

    await screen.findByRole('link', { name: 'Manage' });
    expect(screen.queryByRole('link', { name: 'View store' })).toBeNull();
    // Repair guidance instead of a fabricated link.
    expect(screen.getByText(/open the store page to repair/i)).toBeInTheDocument();
    expect(card()).toHaveAttribute('data-state', 'published');
  });
});

describe('BN parity', () => {
  it('renders the Bengali labels for the tile, setup and unavailable states', async () => {
    h.getManage.mockResolvedValue(null);
    await act(() => i18n.changeLanguage('bn'));
    renderCard();

    expect(await screen.findByRole('link', { name: 'স্টোরফ্রন্ট তৈরি করুন' })).toBeInTheDocument();
    expect(screen.getByText('স্টোরফ্রন্ট সেটআপ')).toBeInTheDocument();

    cleanup();
    queryClient.clear();
    h.getManage.mockRejectedValueOnce(new Error('boom'));
    renderCard();
    await waitFor(() => expect(card()).toHaveAttribute('data-state', 'error'));
    expect(screen.getByText('স্টোরফ্রন্টের অবস্থা পাওয়া যায়নি')).toBeInTheDocument();
  });
});
