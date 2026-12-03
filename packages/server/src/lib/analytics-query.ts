import {
  emptyAnalyticsResponse,
  type AnalyticsEventQuery, type AnalyticsPort, type AnalyticsQuery, type AnalyticsResponse,
} from '@flarebase/ports';

export type AnalyticsGroupBy = 'minute' | 'tenMinute' | 'hour' | 'day';
export type OverviewAutoRange = '1h' | '6h' | '24h';

export function resolveAnalyticsGroupBy(
  range: string,
  start?: string,
  end?: string,
  requestedGroupBy?: string,
): AnalyticsGroupBy {
  if (
    requestedGroupBy === 'minute' ||
    requestedGroupBy === 'tenMinute' ||
    requestedGroupBy === 'hour' ||
    requestedGroupBy === 'day'
  ) {
    return requestedGroupBy;
  }

  if (start && end) {
    const startMs = new Date(start).getTime();
    const endMs = new Date(end).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const diffHours = (endMs - startMs) / 3_600_000;
      if (diffHours <= 1) return 'minute';
      if (diffHours <= 6) return 'tenMinute';
      if (diffHours <= 48) return 'hour';
      return 'day';
    }
  }

  switch (range) {
    case '1h':
      return 'minute';
    case '6h':
      return 'tenMinute';
    case '7d':
    case '30d':
    case '90d':
      return 'day';
    case '24h':
    default:
      return 'hour';
  }
}

export function chooseOverviewAutoRange(oldestTimestamp: number | null, now = Date.now()): OverviewAutoRange {
  if (oldestTimestamp == null || !Number.isFinite(oldestTimestamp)) return '1h';

  const historyMs = Math.max(0, now - oldestTimestamp);
  if (historyMs <= 3 * 3_600_000) return '1h';
  if (historyMs <= 12 * 3_600_000) return '6h';
  return '24h';
}

export async function resolveOverviewAutoRange(
  analytics?: AnalyticsPort, excludeCategory?: string,
): Promise<OverviewAutoRange> {
  return chooseOverviewAutoRange(await analytics?.metrics?.oldestTimestamp(excludeCategory) ?? null);
}

export async function executeAnalyticsQuery(
  analytics: AnalyticsPort | undefined, params: AnalyticsQuery,
): Promise<AnalyticsResponse> {
  return analytics?.metrics?.query(params) ?? emptyAnalyticsResponse();
}

export async function queryAnalyticsEvents(
  analytics: AnalyticsPort | undefined, params: AnalyticsEventQuery,
): Promise<Record<string, unknown>> {
  if (analytics?.events) return analytics.events.query(params);
  switch (params.metric) {
    case 'list': return { events: [], hasMore: false };
    case 'count': return { totalEvents: 0, uniqueUsers: 0 };
    case 'timeSeries': return { timeSeries: [] };
    case 'topEvents': return { topEvents: [] };
    default: return { events: [] };
  }
}
