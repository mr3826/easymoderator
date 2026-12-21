import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Task 6 (B6): logout must not leave shop data in the shared react-query
// singleton. switchShop/createShop already invalidate everything; logout is
// the stronger contract — CLEAR. AuthService is a module singleton whose
// bootstrap probes /auth/me at import, so each test loads a fresh module
// graph with the api mocked (same pattern as auth.marketing.test.ts).

const api = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  switchShop: vi.fn(),
  logout: vi.fn(),
}));

vi.mock('@/api', () => ({ apiClient: api }));

const SHOP_A = { id: 'shop-a', name: 'Shop A', role: 'owner' };
const SHOP_B = { id: 'shop-b', name: 'Shop B', role: 'owner' };

async function loadFreshGraph() {
  api.getAuthContext
    .mockReset()
    .mockResolvedValue({ user: { id: 'u-1' }, currentShop: SHOP_A, allShops: [SHOP_A, SHOP_B] });
  api.logout.mockReset().mockResolvedValue(undefined);
  api.switchShop.mockReset().mockResolvedValue({ currentShop: SHOP_B });

  // resetModules applies to BOTH imports below, so the auth module and the
  // test receive the same fresh queryClient singleton instance.
  const [{ authService }, { queryClient }] = await Promise.all([
    import('./auth'),
    import('./queryClient'),
  ]);
  await authService.ensureInitialized();
  return { authService, queryClient };
}

describe('auth cache lifecycle (B6)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetModules();
  });

  it('logout empties the shared query cache — no cross-account residue', async () => {
    const { authService, queryClient } = await loadFreshGraph();
    queryClient.setQueryData(['shop-ai-settings'], { automation_mode: 'AUTO' });
    queryClient.setQueryData(['channels'], [{ id: 'c1' }]);
    queryClient.setQueryData(['conversations', 'shop-a'], [{ id: 'v1' }]);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(3);

    await authService.logout();

    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(queryClient.getQueryData(['shop-ai-settings'])).toBeUndefined();
    expect(queryClient.getQueryData(['channels'])).toBeUndefined();
  });

  it('switchShop keeps its invalidate-all pattern (pin)', async () => {
    const { authService, queryClient } = await loadFreshGraph();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

    await authService.switchShop('shop-b');

    // No-arg call = EVERY query, the existing tenant-switch contract.
    expect(invalidate).toHaveBeenCalledWith();
    expect(authService.getCurrentShop()?.id).toBe('shop-b');
  });
});
