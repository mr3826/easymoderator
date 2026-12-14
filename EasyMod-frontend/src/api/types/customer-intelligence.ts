/**
 * Customer 360 Lite, Sales Opportunities and Order Confidence (RTO Shield v2).
 * Backend: EasyMod-backend/src/modules/{customer-intelligence,order-confidence}
 * Contract: docs/pilot-intelligence/04-api.md
 */

import type { ChannelType } from './customer';

export type CustomerState = 'NEW' | 'INTERESTED' | 'BUYER' | 'REPEAT_BUYER' | 'AT_RISK' | 'INACTIVE';
export type OpportunityStatus = 'OPEN' | 'ACTIONED' | 'CONVERTED' | 'DISMISSED' | 'EXPIRED';
export type OpportunityStrength = 'HIGH' | 'MEDIUM';
export type OrderOutcome = 'DELIVERED' | 'RETURNED' | 'CANCELLED' | 'IN_PROGRESS';
export type DismissReason = 'NOT_INTERESTED' | 'ALREADY_HANDLED' | 'NOT_A_REAL_REQUEST' | 'OTHER';

export interface PilotStatus {
  customer_intelligence: boolean;
  order_confidence_mode: 'off' | 'shadow' | 'enforce';
}

export interface CustomerOverview {
  total_records: number;
  buyers: number;
  repeat_buyers: number;
  new_buyers: number | null;
  open_opportunities: number;
  scanned_orders: number;
  total_linked_orders: number;
  order_scan_cap: number;
  coverage_complete: boolean;
  definitions: {
    buyers: string;
    repeat_buyers: string;
    new_buyers: string;
    open_opportunities: string;
    order_linkage: string;
  };
}

export interface StateReason {
  code: string;
  params?: Record<string, number | string>;
}

export interface CustomerOrderCoverage {
  scanned: number;
  total: number;
  cap: number;
  complete: boolean;
}

export interface Customer360ListItem {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  channel_type: ChannelType;
  profile_pic: string | null;
  first_seen_at: string | null;
  state: CustomerState;
  state_reasons: StateReason[];
  total_orders: number;
  delivered_orders: number;
  returned_orders: number;
  delivered_value: number;
  order_coverage?: CustomerOrderCoverage;
  last_order_at: string | null;
  last_activity_at: string | null;
  /** CI-06/CI-14: earliest recorded DELIVERED order time (null = not provable). */
  first_delivered_at: string | null;
  /** CI-02/CI-10: latest delivered time; approximate = updated_at fallback. */
  last_delivered_at?: string | null;
  last_delivered_at_approximate?: boolean;
  /** CI-06 follow_up_due input: 24h contact window currently open. */
  contact_window_open?: boolean;
  open_opportunity: { id: string; status: OpportunityStatus; strength: OpportunityStrength; reasons: string[] } | null;
}

/** CI-06: server-defined segments; membership + definitions come from the API. */
export type CustomerSegment =
  | 'repeat_buyer'
  | 'new_buyer'
  | 'interested'
  | 'inactive'
  | 'follow_up_due'
  | 'returned_history';

export interface SegmentCoverage {
  customers_scanned: number;
  customers_total: number;
  cap: number | null;
  complete: boolean;
  order_coverage_complete?: boolean;
}

export interface Customer360ListResponse {
  data: Customer360ListItem[];
  total: number;
  page: number;
  pageSize: number;
  /** The full server-authoritative segment map, on EVERY list response. */
  segment_definitions?: Record<CustomerSegment, string>;
  segment_definitions_version?: string;
  segment?: CustomerSegment;
  segment_definition?: string;
  segment_coverage?: SegmentCoverage;
}

export interface Contactability {
  platform: string | null;
  window_open: boolean;
  window_closes_at: string | null;
  reason: 'WITHIN_24H_WINDOW' | 'OUTSIDE_24H_WINDOW' | 'OPTED_OUT' | 'NO_INBOUND_MESSAGE' | 'NOT_A_MESSAGING_CHANNEL';
}

export interface OpportunitySignal {
  code: string;
  source: 'MESSAGE' | 'ORDER_SESSION';
  intent_id: string | null;
  attribute: string | null;
  checkout_step: string | null;
  message_id: string | null;
  at: string;
}

export interface RecommendedAction {
  code: 'REPLY_IN_INBOX' | 'WAIT_FOR_CUSTOMER_MESSAGE' | 'DO_NOT_CONTACT' | 'CONTACT_BY_PHONE';
  window_closes_at?: string;
  reason?: string;
}

export interface Opportunity {
  id: string;
  status: OpportunityStatus;
  strength: OpportunityStrength;
  reasons: string[];
  signals: OpportunitySignal[];
  product_refs: Array<{ product_id: string; name: string | null; quantity?: number }>;
  customer_id: string;
  conversation_id: string | null;
  first_signal_at: string;
  last_signal_at: string;
  detected_at: string;
  actioned_at: string | null;
  /** CI-08: the deadline the next expiry sweep will use (derived, null terminal). */
  expires_at?: string | null;
  /** CI-08: advisory contactability of the attached customer (null if none). */
  contactability?: Contactability | null;
  /** CI-08: acting/resolving user ids (no server-side name resolution). */
  actioned_by?: string | null;
  resolved_by?: string | null;
  converted_order_id: string | null;
  resolved_at: string | null;
  resolution_reason: string | null;
  recommended_action: RecommendedAction | null;
  customer: { id: string; name: string | null; channel_type: ChannelType } | null;
}

/** CI-08 list controls; RESOLVED = CONVERTED+DISMISSED+EXPIRED. */
export type OpportunityListStatus = 'LIVE' | OpportunityStatus | 'RESOLVED';
export type OpportunitySort = 'priority' | 'recent';

export interface OpportunityListResponse {
  data: Opportunity[];
  total: number;
  page: number;
  pageSize: number;
  sort?: OpportunitySort;
  sort_definition?: string;
}

export interface CommerceSummary {
  total_orders: number;
  delivered_orders: number;
  returned_orders: number;
  cancelled_orders: number;
  in_progress_orders: number;
  ordered_value: number;
  delivered_value: number;
  first_order_at: string | null;
  last_order_at: string | null;
  last_delivered_at: string | null;
  /** CI-06/CI-14: earliest recorded DELIVERED order time (null = not provable). */
  first_delivered_at?: string | null;
  /** CI-10: last_delivered_at came from the row's update time, not delivered_at. */
  last_delivered_at_approximate?: boolean;
  order_coverage?: CustomerOrderCoverage;
}

export interface CustomerOrderRow {
  id: string;
  order_number: string | null;
  created_at: string;
  total: number;
  order_status: string;
  payment_status: string | null;
  delivery_status: string | null;
  delivery_provider: string | null;
  outcome: OrderOutcome;
  link: 'CUSTOMER' | 'PHONE_MATCH';
  /** CI-10: PHONE_MATCH whose normalized number is shared by >1 customer. */
  phone_match_ambiguous?: boolean;
  confidence: { decision: ConfidenceDecision; resolution: string | null; last_gate_result: string | null; outcome: string | null } | null;
}

export interface TimelineEvent {
  type: string;
  at: string;
  order_id?: string;
  order_number?: string | null;
  conversation_id?: string;
  opportunity_id?: string;
  strength?: OpportunityStrength;
  reasons?: string[];
  total?: number;
  provider?: string | null;
  customer_messages?: number;
  approximate_time?: boolean;
  link?: 'CUSTOMER' | 'PHONE_MATCH';
  phone_match_ambiguous?: boolean;
}

export interface RtoSignal {
  available: boolean;
  reason?: string;
  tier?: 'block' | 'verify' | 'clear';
  risk_score?: number;
  list?: 'SHOP_LIST' | 'NETWORK_LIST' | null;
  network?: { shops_reported: number; total_attempts: number; rto_rate: number } | null;
}

export interface Customer360Detail {
  customer: {
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
    channel_type: ChannelType;
    profile_pic: string | null;
    first_seen_at: string | null;
    last_activity_at: string | null;
    last_inbound_at: string | null;
    page: { id: string; name: string | null; platform: string } | null;
  };
  contactability: Contactability;
  state: CustomerState;
  state_reasons: StateReason[];
  state_rules_version: string;
  summary: CommerceSummary;
  rto_signal: RtoSignal;
  orders: CustomerOrderRow[];
  conversations: Array<{ id: string; channel: string; status: string; started_at: string; last_activity_at: string; customer_messages: number }>;
  opportunities: Opportunity[];
  timeline: TimelineEvent[];
}

export type ConfidenceDecision = 'READY' | 'VERIFY' | 'MANUAL_REVIEW';
export type VerifyMethod = 'PHONE_CALL' | 'CHAT' | 'IN_PERSON' | 'OTHER';

export interface ConfidenceReason {
  code: string;
  severity: 'BLOCK' | 'REVIEW' | 'VERIFY' | 'INFO';
  source: string;
  evidence: Record<string, unknown>;
}

export interface OrderConfidenceDecision {
  order_id: string;
  mode: 'off' | 'shadow' | 'enforce';
  decision: ConfidenceDecision | null;
  effective_state?: ConfidenceDecision;
  bookable?: boolean;
  required_action?: 'NONE' | 'VERIFY' | 'APPROVE' | 'NOT_BOOKABLE';
  reasons?: ConfidenceReason[];
  rules_version?: string;
  evaluated_at?: string;
  decision_version?: number;
  resolution?: {
    type: 'VERIFIED' | 'APPROVED';
    level: string;
    method: string | null;
    note: string | null;
    resolved_by: string | null;
    resolved_at: string | null;
    applies: boolean;
    stale: boolean;
  } | null;
  gate?: { last_result: string | null; last_at: string | null; held_count: number };
  released_at?: string | null;
  outcome?: string | null;
  outcome_at?: string | null;
  history?: Array<{ at: string; event: string; decision?: string; from?: string; reasons?: string[]; actor?: string | null; method?: string | null }>;
}

/** CI-13: product/variant demand — three separate denominators, never blended. */
export interface ProductDemandScanCoverage {
  scanned: number;
  total?: number;
  cap: number;
  complete: boolean;
}

export interface ProductDemandVariant {
  variant_id: string;
  cart_events: number;
  ordered_units: number;
  delivered_units: number;
}

export interface ProductDemandLine {
  product_id: string;
  product_name: string | null;
  product_missing: boolean;
  inquiry_opportunities: number;
  inquiry_units: number;
  view_events: number;
  cart_events: number;
  ordered_units: number;
  delivered_units: number;
  variants: ProductDemandVariant[];
}

export interface ProductDemand {
  window_days: number;
  since: string;
  basis_version: string;
  top: ProductDemandLine[];
  variant_questions: { opportunities: number; linked_to_products: false };
  coverage: {
    opportunities: ProductDemandScanCoverage;
    funnel_events: ProductDemandScanCoverage;
    orders: ProductDemandScanCoverage;
    order_items_scanned: number;
    complete: boolean;
  };
  definitions: Record<string, string>;
}

/**
 * CI-02 (GET /opportunities/summary): funnel + delivery outcomes over the
 * window. conversion_rate is resolved-only and null when nothing resolved
 * (never 0); medians null when unmeasurable. converted_outcomes dedupes order
 * references; complete:false + orders_scanned make truncation visible.
 */
export interface OpportunitySummary {
  window_days: number;
  detected: number;
  /** M2: true when the scan hit its 20000-row cap (newest-first) — every figure is a lower bound. */
  truncated: boolean;
  by_status: Record<'OPEN' | 'ACTIONED' | 'CONVERTED' | 'DISMISSED' | 'EXPIRED', number>;
  by_strength: Record<'HIGH' | 'MEDIUM', number>;
  dismissed_by_reason: Record<string, number>;
  conversion_rate: number | null;
  median_minutes_to_action: number | null;
  median_minutes_to_order: number | null;
  converted_outcomes: {
    delivered: number;
    returned: number;
    cancelled: number;
    in_progress: number;
    orders_scanned: number;
    complete: boolean;
  };
}
