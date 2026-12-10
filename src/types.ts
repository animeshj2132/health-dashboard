// Shared between the API (server.ts) and the page (web/main.ts).

export interface UsageRow {
  date: string; // YYYY-MM-DD
  service: string;
  region: string | null;
  requests: number;
  errors: number;
  p95_ms: number | null; // null = missing in source, excluded from latency figures
  cost_usd: number | null; // null = missing or invalid in source, excluded from cost figures
}

export type IssueType =
  | 'invalid_row' | 'invalid_date' | 'missing_service' | 'invalid_counts' | 'errors_exceed_requests'
  | 'duplicate_row' | 'service_name_case' | 'service_mislabel' | 'unknown_service'
  | 'missing_p95' | 'invalid_cost' | 'conflicting_row' | 'missing_day';

export interface DataIssue {
  type: IssueType;
  date: string | null;
  service: string | null;
  detail: string;
  action: string;
}

export interface CleanResult {
  rows: UsageRow[];
  issues: DataIssue[];
  services: string[];
}

export interface Aggregate {
  requests: number;
  errors: number;
  errorRate: number | null;
  p95: number | null;
  cost: number | null;
  costPerMillion: number | null;
  days: number;
}

export type Metric = 'errorRate' | 'p95' | 'requests' | 'cost';
export type AlertMetric = 'errorRate' | 'p95' | 'costPerMillion';
export type Severity = 'high' | 'medium';

export interface Alert {
  service: string;
  metric: AlertMetric;
  label: string;
  change: number;
  before: number;
  after: number;
  severity: Severity;
  message: string;
}

export interface DailyPoint {
  date: string;
  requests: number;
  errorRate: number | null;
  p95: number | null;
  cost: number | null;
}

export interface ServiceSummary extends Aggregate {
  service: string;
  region: string | null;
  trend: { p95: number | null; errorRate: number | null; requests: number | null } | null;
  daily: DailyPoint[];
}

export interface Summary {
  range: { from: string; to: string; comparisonDays: number | null };
  dataRange: { from: string; to: string };
  totals: Aggregate;
  recent: Aggregate | null;
  previous: Aggregate | null;
  perService: ServiceSummary[];
  daily: DailyPoint[];
  alerts: Alert[];
  note?: string;
}

export interface Query {
  service?: string;
  from?: string;
  to?: string;
}
