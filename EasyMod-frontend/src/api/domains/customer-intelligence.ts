/**
 * Customer 360 Lite + Sales Opportunities API Domain
 * Backend: EasyMod-backend/src/modules/customer-intelligence
 */

import { httpClient } from '@/shared/lib/http/client';
import type { AxiosResponse } from 'axios';
import type { ApiResponse } from '../types/common';
import type { ChannelType } from '../types/customer';
import type {
  Customer360Detail,
  Customer360ListItem,
  Customer360ListResponse,
  CustomerOverview,
  CustomerSegment,
  DismissReason,
  Opportunity,
  OpportunityListResponse,
  OpportunityListStatus,
  OpportunitySort,
  OpportunityStrength,
  OpportunitySummary,
  PilotStatus,
  ProductDemand,
} from '../types/customer-intelligence';

type ListBody<T> = { success: boolean; data: T[]; total: number; page: number; pageSize: number };

/** Which pilot features are on for the current shop (always answers). */
export async function getPilotStatus(): Promise<PilotStatus> {
  const response: AxiosResponse<ApiResponse<PilotStatus>> = await httpClient.get('/api/customer-intelligence/status');
  return response.data.data;
}

export async function getCustomerOverview(): Promise<CustomerOverview> {
  const response: AxiosResponse<ApiResponse<CustomerOverview>> = await httpClient.get(
    '/api/customer-intelligence/overview',
  );
  return response.data.data;
}

export async function listCustomers360(params: {
  page?: number;
  pageSize?: number;
  search?: string;
  phone?: string;
  channel_type?: ChannelType;
  view?: 'all' | 'opportunities';
  segment?: CustomerSegment;
} = {}): Promise<Customer360ListResponse> {
  const response: AxiosResponse<ListBody<Customer360ListItem> & {
    segment?: CustomerSegment;
    segment_definition?: string;
    segment_definitions?: Record<CustomerSegment, string>;
    segment_definitions_version?: string;
    segment_coverage?: Customer360ListResponse['segment_coverage'];
  }> = await httpClient.get('/api/customer-intelligence/customers', { params });
  const body = response.data;
  return {
    data: body.data ?? [],
    total: body.total ?? 0,
    page: body.page ?? 1,
    pageSize: body.pageSize ?? 20,
    ...(body.segment_definitions
      ? {
        segment_definitions: body.segment_definitions,
        segment_definitions_version: body.segment_definitions_version,
      }
      : {}),
    ...(body.segment
      ? {
        segment: body.segment,
        segment_definition: body.segment_definition,
        segment_coverage: body.segment_coverage,
      }
      : {}),
  };
}

export async function getOpportunitySummary(days = 30): Promise<OpportunitySummary> {
  const response: AxiosResponse<ApiResponse<OpportunitySummary>> = await httpClient.get(
    '/api/customer-intelligence/opportunities/summary',
    { params: { days } },
  );
  return response.data.data;
}

export async function getCustomer360(customerId: string): Promise<Customer360Detail> {
  const response: AxiosResponse<ApiResponse<Customer360Detail>> = await httpClient.get(
    `/api/customer-intelligence/customers/${encodeURIComponent(customerId)}`,
  );
  return response.data.data;
}

export async function listOpportunities(params: {
  status?: OpportunityListStatus;
  strength?: OpportunityStrength;
  sort?: OpportunitySort;
  page?: number;
  pageSize?: number;
} = {}): Promise<OpportunityListResponse> {
  const response: AxiosResponse<ListBody<Opportunity> & { sort?: OpportunitySort; sort_definition?: string }> =
    await httpClient.get('/api/customer-intelligence/opportunities', { params });
  const body = response.data;
  return {
    data: body.data ?? [],
    total: body.total ?? 0,
    page: body.page ?? 1,
    pageSize: body.pageSize ?? 20,
    ...(body.sort ? { sort: body.sort, sort_definition: body.sort_definition } : {}),
  };
}

export async function getProductDemand(params: { days?: number } = {}): Promise<ProductDemand> {
  const response: AxiosResponse<ApiResponse<ProductDemand>> = await httpClient.get(
    '/api/customer-intelligence/product-demand',
    { params },
  );
  return response.data.data;
}

export async function markOpportunityContacted(opportunityId: string): Promise<Opportunity> {
  const response: AxiosResponse<ApiResponse<Opportunity>> = await httpClient.post(
    `/api/customer-intelligence/opportunities/${encodeURIComponent(opportunityId)}/contacted`,
    {},
  );
  return response.data.data;
}

export async function dismissOpportunity(opportunityId: string, reason: DismissReason): Promise<Opportunity> {
  const response: AxiosResponse<ApiResponse<Opportunity>> = await httpClient.post(
    `/api/customer-intelligence/opportunities/${encodeURIComponent(opportunityId)}/dismiss`,
    { reason },
  );
  return response.data.data;
}
