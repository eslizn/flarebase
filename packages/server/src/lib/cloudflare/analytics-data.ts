export interface AnalyticsQuery {
  range: string;      // '1h'|'6h'|'24h'|'7d'|'30d'|'90d'
  category?: string;  // filter by category
  metric: string;     // 'overview'|'timeSeries'|'breakdown'|'topEndpoints'
  groupBy?: string;   // 'minute'|'tenMinute'|'hour'|'day'
  excludeCategory?: string; // exclude a category (e.g. 'admin' to hide dashboard traffic)
  start?: string;     // ISO timestamp for custom start range
  end?: string;       // ISO timestamp for custom end range
}

export interface AnalyticsSummary {
  totalRequests: number;
  totalErrors: number;
  avgLatency: number;
  uniqueUsers: number;
}

export interface TimeSeriesPoint {
  timestamp: number;
  requests: number;
  errors: number;
  avgLatency: number;
  uniqueUsers: number;
}

export interface BreakdownItem {
  label: string;
  count: number;
  percentage: number;
  avgLatency?: number;
  errorRate?: number;
}

export interface TopItem {
  label: string;
  count: number;
  avgLatency: number;
  errorRate: number;
}

export interface AnalyticsResponse {
  timeSeries: TimeSeriesPoint[];
  summary: AnalyticsSummary;
  breakdown: BreakdownItem[];
  topItems: TopItem[];
}

export interface AnalyticsLogEntry {
  // Core fields (original)
  method: string;
  path: string;
  status: number;
  duration: number;
  userId?: string;
  error?: string;
  timestamp?: number;
  // Route classification (from route-parser)
  category?: string;
  subcategory?: string;
  target1?: string;
  target2?: string;
  operation?: string;
  // Request context
  region?: string;
  requestSize?: number;
  responseSize?: number;
  resultCount?: number;
}

export interface AnalyticsEvent {
  timestamp: number;
  userId: string | null;
  eventName: string;
  properties: Record<string, unknown> | null;
  region: string;
}

export interface AnalyticsEventQuery {
  range: string;
  metric: string;
  groupBy: string;
  limit: string;
  event?: string;
  excludeEvents?: string[];
  userId?: string;
  cursor?: string;
}

/** Operational logs and optional aggregate/history and custom-event storage. */
export interface Analytics {
  recordLog(entry: AnalyticsLogEntry): void;
  /** Present only when the deployment can query operational metrics. */
  readonly metrics?: {
    query(params: AnalyticsQuery): Promise<AnalyticsResponse>;
    oldestTimestamp(excludeCategory?: string): Promise<number | null>;
  };
  /** Custom events are a separate capability, not a query into request logs. */
  readonly events?: {
    append(events: readonly AnalyticsEvent[]): Promise<void>;
    query(params: AnalyticsEventQuery): Promise<Record<string, unknown>>;
  };
}

export function parseTimeRange(range: string, start?: string, end?: string): { startTs: number; endTs: number } {
  if (start && end) {
    const startTs = new Date(start).getTime();
    const endTs = new Date(end).getTime();
    if (Number.isFinite(startTs) && Number.isFinite(endTs) && endTs >= startTs) {
      return { startTs, endTs };
    }
  }

  const now = Date.now();
  let startTs: number;

  switch (range) {
    case '1h':  startTs = now - 3600_000;         break;
    case '6h':  startTs = now - 6 * 3600_000;     break;
    case '24h': startTs = now - 86400_000;         break;
    case '7d':  startTs = now - 7 * 86400_000;     break;
    case '30d': startTs = now - 30 * 86400_000;    break;
    case '90d': startTs = now - 90 * 86400_000;    break;
    default:    startTs = now - 86400_000;          break;
  }

  return { startTs, endTs: now };
}

export function emptyAnalyticsResponse(): AnalyticsResponse {
  return {
    timeSeries: [],
    summary: { totalRequests: 0, totalErrors: 0, avgLatency: 0, uniqueUsers: 0 },
    breakdown: [],
    topItems: [],
  };
}
