import { afterEach, describe, expect, it, vi } from 'vitest';
import * as customerIntelligence from '../customer-intelligence';
import { httpClient } from '@/shared/lib/http/client';

vi.mock('@/shared/lib/http/client', () => ({
  httpClient: { get: vi.fn(), post: vi.fn() },
}));

afterEach(() => vi.clearAllMocks());

describe('customer intelligence API', () => {
  it('returns overview definitions and coverage from the gated overview endpoint', async () => {
    const overview = {
      total_records: 10,
      buyers: 4,
      repeat_buyers: 2,
      new_buyers: 1,
      open_opportunities: 3,
      scanned_orders: 10,
      total_linked_orders: 10,
      order_scan_cap: 1000,
      coverage_complete: true,
      definitions: {
        buyers: 'At least one delivered order',
        repeat_buyers: 'At least two delivered orders',
        new_buyers: 'First delivered order in the last 30 days',
        open_opportunities: 'Live opportunities',
        order_linkage: 'Customer metrics use linked orders only',
      },
    };
    (httpClient.get as any).mockResolvedValue({ data: { data: overview } });

    await expect(customerIntelligence.getCustomerOverview()).resolves.toEqual(overview);
    expect(httpClient.get).toHaveBeenCalledWith('/api/customer-intelligence/overview');
  });

  it('forwards customer search and AND filters to the 360 list', async () => {
    (httpClient.get as any).mockResolvedValue({
      data: { data: [], total: 0, page: 1, pageSize: 20 },
    });

    await customerIntelligence.listCustomers360({
      page: 2,
      pageSize: 20,
      search: '01712345678',
      phone: '01712345678',
      channel_type: 'messenger',
    });

    expect(httpClient.get).toHaveBeenCalledWith('/api/customer-intelligence/customers', {
      params: {
        page: 2,
        pageSize: 20,
        search: '01712345678',
        phone: '01712345678',
        channel_type: 'messenger',
      },
    });
  });

  it('forwards the server segment id and projects segment meta + definitions map (CI-06)', async () => {
    (httpClient.get as any).mockResolvedValue({
      data: {
        data: [], total: 3, page: 1, pageSize: 20,
        segment: 'follow_up_due',
        segment_definition: 'Open opportunity inside the 24h window',
        segment_definitions: {
          repeat_buyer: 'two+ delivered', new_buyer: 'first delivered <=30d', interested: 'open opp',
          inactive: '90d silent', follow_up_due: 'open window', returned_history: 'has return',
        },
        segment_definitions_version: 'customer-segments/1.0.0',
        segment_coverage: { customers_scanned: 40, customers_total: 3, cap: 2000, complete: true },
      },
    });

    const out = await customerIntelligence.listCustomers360({ segment: 'follow_up_due' });

    expect(httpClient.get).toHaveBeenCalledWith('/api/customer-intelligence/customers', {
      params: { segment: 'follow_up_due' },
    });
    expect(out.segment).toBe('follow_up_due');
    expect(out.segment_definition).toContain('24h');
    expect(out.segment_definitions?.repeat_buyer).toBeTruthy();
    expect(out.segment_coverage?.complete).toBe(true);
  });

  it('forwards strength, sort and RESOLVED status to the opportunities list (CI-08)', async () => {
    (httpClient.get as any).mockResolvedValue({
      data: { data: [], total: 0, page: 1, pageSize: 20 },
    });

    await customerIntelligence.listOpportunities({ status: 'RESOLVED', strength: 'HIGH', sort: 'recent', page: 1 });

    expect(httpClient.get).toHaveBeenCalledWith('/api/customer-intelligence/opportunities', {
      params: { status: 'RESOLVED', strength: 'HIGH', sort: 'recent', page: 1, pageSize: undefined },
    });
  });

  it('fetches the lead summary window (CI-02)', async () => {
    (httpClient.get as any).mockResolvedValue({
      data: { data: { window_days: 90, detected: 2 } },
    });

    await expect(customerIntelligence.getOpportunitySummary(90)).resolves.toMatchObject({ window_days: 90 });
    expect(httpClient.get).toHaveBeenCalledWith('/api/customer-intelligence/opportunities/summary', { params: { days: 90 } });
  });

  it('fetches product demand with its days window (CI-13)', async () => {
    (httpClient.get as any).mockResolvedValue({
      data: { data: { window_days: 180, top: [], coverage: { complete: true } } },
    });

    await expect(customerIntelligence.getProductDemand({ days: 180 })).resolves.toMatchObject({ window_days: 180 });
    expect(httpClient.get).toHaveBeenCalledWith('/api/customer-intelligence/product-demand', { params: { days: 180 } });
  });
});
