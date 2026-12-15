import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { httpClient } from '../client';

/**
 * M01 AUTH-03: the backend CAS rotation answers a concurrent same-token
 * refresh with 409 AUTH_REFRESH_CONFLICT. Because the winner's Set-Cookie
 * already updated the shared browser jar, one immediate retry must succeed —
 * a benign cross-tab race must never sign the user out. Other failures stay
 * definitive.
 */
const withRefreshAdapter = async (
  statuses: number[],
): Promise<{ calls: number; error?: unknown }> => {
  const axiosInstance = httpClient.getAxiosInstance();
  const originalAdapter = axiosInstance.defaults.adapter;
  let calls = 0;

  axiosInstance.defaults.adapter = vi.fn(async (config: any) => {
    if (!config.url?.includes('/api/auth/refresh')) {
      throw new Error(`unexpected request ${config.url}`);
    }
    const status = statuses[Math.min(calls, statuses.length - 1)];
    calls += 1;
    const response = {
      data: {},
      status,
      statusText: 'OK',
      headers: {},
      config,
    };
    if (status >= 400) {
      const err: any = new Error(`Request failed with status ${status}`);
      err.config = config;
      err.response = response;
      throw err;
    }
    return response;
  });

  try {
    await httpClient.refreshAuthToken();
    return { calls };
  } catch (error) {
    return { calls, error };
  } finally {
    axiosInstance.defaults.adapter = originalAdapter;
  }
};

describe('HTTP client — web refresh 409 CAS conflict handling', () => {
  beforeEach(() => {
    localStorage.clear();
    httpClient.setShopId(null);
    httpClient.clearCsrfToken();
  });

  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('retries once after a 409 and succeeds (the other tab won the race)', async () => {
    const { calls, error } = await withRefreshAdapter([409, 200]);
    expect(error).toBeUndefined();
    expect(calls).toBe(2);
  });

  it('stays definitive when the retry also hits 409', async () => {
    const { calls, error } = await withRefreshAdapter([409, 409]);
    expect(error).toBeTruthy();
    expect(calls).toBe(2);
  });

  it('does not retry on 401 (dead session stays a sign-out)', async () => {
    const { calls, error } = await withRefreshAdapter([401]);
    expect(error).toBeTruthy();
    expect(calls).toBe(1);
  });
});
