/**
 * Billing standing domain — fail-closed parser matrix.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getBillingStanding,
  parseBillingStanding,
  billingStandingQueryKey,
} from '../billingStanding';
import { httpClient } from '@/shared/lib/http/client';

vi.mock('@/shared/lib/http/client', () => ({
  httpClient: {
    get: vi.fn(),
  },
}));

vi.mock('@/app/lib/auth', () => ({
  authService: { getCurrentShopId: vi.fn(() => 'shop-1') },
}));

const VALID = {
  overdue: false,
  contractVersion: '1.0.0',
  dueDays: 7,
  payUrl: 'https://app.easymoderator.com/subscription',
  claimId: 'billing.overdue_policy',
};

describe('parseBillingStanding', () => {
  it('accepts a clear-standing payload with the frozen contract metadata', () => {
    expect(parseBillingStanding(VALID)).toEqual(VALID);
  });

  it('accepts overdue=true', () => {
    expect(parseBillingStanding({ ...VALID, overdue: true }).overdue).toBe(true);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'overdue'],
  ])('rejects a %s payload (neutral, never false-clear)', (_label, value) => {
    expect(() => parseBillingStanding(value)).toThrow(/payload must be an object/);
  });

  it.each([
    ['missing', undefined],
    ['string', 'true'],
    ['number', 0],
    ['null', null],
  ])('rejects overdue=%s — absence is never read as clear', (_label, value) => {
    expect(() => parseBillingStanding({ ...VALID, overdue: value })).toThrow(/overdue/);
  });

  it('rejects a contract version that drifted from the frontend mirror', () => {
    expect(() => parseBillingStanding({ ...VALID, contractVersion: '2.0.0' }))
      .toThrow(/contractVersion/);
  });

  it('rejects dueDays that drifted from the frozen contract', () => {
    expect(() => parseBillingStanding({ ...VALID, dueDays: 30 })).toThrow(/dueDays/);
    expect(() => parseBillingStanding({ ...VALID, dueDays: 7.5 })).toThrow(/dueDays/);
  });

  it.each([
    ['empty payUrl', ''],
    ['missing payUrl', undefined],
    ['non-string payUrl', 42],
    ['empty claimId', ''],
    ['missing claimId', undefined],
  ])('rejects malformed routing metadata (%s)', (_label, value) => {
    const isClaim = String(_label).includes('claimId');
    const payload = { ...VALID, [isClaim ? 'claimId' : 'payUrl']: value };
    expect(() => parseBillingStanding(payload)).toThrow(isClaim ? /claimId/ : /payUrl/);
  });
});

describe('getBillingStanding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads the tenant-scoped endpoint and returns the parsed shape', async () => {
    (httpClient.get as any).mockResolvedValue({ data: { success: true, data: VALID } });
    await expect(getBillingStanding()).resolves.toEqual(VALID);
    expect(httpClient.get).toHaveBeenCalledWith('/api/commercial/billing-standing');
  });

  it('throws on a malformed body instead of reporting a false clear', async () => {
    (httpClient.get as any).mockResolvedValue({ data: { success: true, data: [] } });
    await expect(getBillingStanding()).rejects.toThrow(/payload must be an object/);
  });

  it('propagates transport failures (503 → rejection, never overdue=false)', async () => {
    (httpClient.get as any).mockRejectedValue(Object.assign(new Error('unavailable'), {
      response: { status: 503, data: { code: 'BILLING_STANDING_UNAVAILABLE' } },
    }));
    await expect(getBillingStanding()).rejects.toThrow('unavailable');
  });
});

describe('billingStandingQueryKey', () => {
  it('is keyed by shop id', () => {
    expect(billingStandingQueryKey('shop-a')).toEqual(['billing-standing', 'shop-a']);
  });

  it('differs per shop so switching cannot leak standing', () => {
    expect(billingStandingQueryKey('shop-a')).not.toEqual(billingStandingQueryKey('shop-b'));
  });
});
