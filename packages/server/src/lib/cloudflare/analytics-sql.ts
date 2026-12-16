import { parseTimeRange, type AnalyticsQuery, type AnalyticsResponse, type AnalyticsSummary, type BreakdownItem, type TimeSeriesPoint, type TopItem } from './analytics-data.js';

interface AEQueryResult {
  data: Record<string, unknown>[];
}

/** Get the Analytics Engine timestamp format for a given timestamp (seconds) */
function toAETimestamp(ts: number): string {
  return new Date(ts).toISOString().replace('T', ' ').replace('Z', '');
}

/** Get group-by interval SQL expression for Analytics Engine */
function aeGroupByInterval(groupBy: string): string {
  switch (groupBy) {
    case 'minute': return "toStartOfInterval(timestamp, INTERVAL '1' MINUTE)";
    case 'tenMinute': return "toStartOfInterval(timestamp, INTERVAL '10' MINUTE)";
    case 'hour':   return "toStartOfInterval(timestamp, INTERVAL '1' HOUR)";
    case 'day':    return "toStartOfInterval(timestamp, INTERVAL '1' DAY)";
    default:       return "toStartOfInterval(timestamp, INTERVAL '1' HOUR)";
  }
}

// ─── Escaping ───

/** Basic SQL string escaping to prevent injection in interpolated values */
export function escapeSql(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

// ─── Analytics Engine SQL Builders ───

export const AE_DATASET = 'ANALYTICS';
const SERVER_ERROR_STATUS = 500;

/** Build Analytics Engine SQL for overview query (summary + timeSeries + breakdown + topItems) */
export function buildOverviewSQL(params: AnalyticsQuery): string[] {
  const { startTs, endTs } = parseTimeRange(params.range, params.start, params.end);
  const start = toAETimestamp(startTs);
  const end = toAETimestamp(endTs);
  const catFilter = params.category ? ` AND blob5 = '${escapeSql(params.category)}'` : '';
  const excludeFilter = params.excludeCategory ? ` AND blob5 != '${escapeSql(params.excludeCategory)}'` : '';
  const interval = aeGroupByInterval(params.groupBy || 'hour');

  // 1. Summary
  const summarySQL = `
    SELECT
      SUM(_sample_interval) as totalRequests,
      SUM(IF(double1 >= ${SERVER_ERROR_STATUS}, _sample_interval, 0)) as totalErrors,
      AVG(double2) as avgLatency,
      COUNT(DISTINCT index1) as uniqueUsers
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
  `;

  // 2. Time series
  const tsSQL = `
    SELECT
      ${interval} as ts,
      SUM(_sample_interval) as requests,
      SUM(IF(double1 >= ${SERVER_ERROR_STATUS}, _sample_interval, 0)) as errors,
      AVG(double2) as avgLatency,
      COUNT(DISTINCT index1) as uniqueUsers
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
    GROUP BY ts
    ORDER BY ts
  `;

  // 3. Category breakdown
  const breakdownSQL = `
    SELECT
      blob5 as label,
      SUM(_sample_interval) as count
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
    GROUP BY blob5
    ORDER BY count DESC
    LIMIT 20
  `;

  // 4. Top endpoints
  const topSQL = `
    SELECT
      blob2 as label,
      SUM(_sample_interval) as count,
      AVG(double2) as avgLatency,
      SUM(IF(double1 >= ${SERVER_ERROR_STATUS}, _sample_interval, 0)) * 100.0 / SUM(_sample_interval) as errorRate
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
    GROUP BY blob2
    ORDER BY count DESC
    LIMIT 10
  `;

  return [summarySQL, tsSQL, breakdownSQL, topSQL];
}

/** Build Analytics Engine SQL for time series only */
export function buildTimeSeriesSQL(params: AnalyticsQuery): string {
  const { startTs, endTs } = parseTimeRange(params.range, params.start, params.end);
  const start = toAETimestamp(startTs);
  const end = toAETimestamp(endTs);
  const catFilter = params.category ? ` AND blob5 = '${escapeSql(params.category)}'` : '';
  const excludeFilter = params.excludeCategory ? ` AND blob5 != '${escapeSql(params.excludeCategory)}'` : '';
  const interval = aeGroupByInterval(params.groupBy || 'hour');

  return `
    SELECT
      ${interval} as ts,
      SUM(_sample_interval) as requests,
      SUM(IF(double1 >= ${SERVER_ERROR_STATUS}, _sample_interval, 0)) as errors,
      AVG(double2) as avgLatency,
      COUNT(DISTINCT index1) as uniqueUsers
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
    GROUP BY ts
    ORDER BY ts
  `;
}

/** Build Analytics Engine SQL for breakdown */
export function buildBreakdownSQL(params: AnalyticsQuery): string {
  const { startTs, endTs } = parseTimeRange(params.range, params.start, params.end);
  const start = toAETimestamp(startTs);
  const end = toAETimestamp(endTs);
  const catFilter = params.category ? ` AND blob5 = '${escapeSql(params.category)}'` : '';
  const excludeFilter = params.excludeCategory ? ` AND blob5 != '${escapeSql(params.excludeCategory)}'` : '';

  // If filtering by category, break down by subcategory; otherwise by category
  const groupCol = params.category ? 'blob6' : 'blob5';

  return `
    SELECT
      ${groupCol} as label,
      SUM(_sample_interval) as count,
      AVG(double2) as avgLatency,
      SUM(IF(double1 >= ${SERVER_ERROR_STATUS}, _sample_interval, 0)) * 100.0 / SUM(_sample_interval) as errorRate
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
    GROUP BY ${groupCol}
    ORDER BY count DESC
    LIMIT 20
  `;
}

/** Build Analytics Engine SQL for top endpoints */
export function buildTopEndpointsSQL(params: AnalyticsQuery): string {
  const { startTs, endTs } = parseTimeRange(params.range, params.start, params.end);
  const start = toAETimestamp(startTs);
  const end = toAETimestamp(endTs);
  const catFilter = params.category ? ` AND blob5 = '${escapeSql(params.category)}'` : '';
  const excludeFilter = params.excludeCategory ? ` AND blob5 != '${escapeSql(params.excludeCategory)}'` : '';

  return `
    SELECT
      blob2 as label,
      SUM(_sample_interval) as count,
      AVG(double2) as avgLatency,
      SUM(IF(double1 >= ${SERVER_ERROR_STATUS}, _sample_interval, 0)) * 100.0 / SUM(_sample_interval) as errorRate
    FROM ${AE_DATASET}
    WHERE timestamp >= '${start}' AND timestamp < '${end}'${catFilter}${excludeFilter}
    GROUP BY blob2
    ORDER BY count DESC
    LIMIT 20
  `;
}

// ─── Response Transformers ───

/** Transform Analytics Engine API response to standard format */
export function transformAEResponse(
  summaryData: AEQueryResult,
  timeSeriesData: AEQueryResult,
  breakdownData: AEQueryResult,
  topData: AEQueryResult,
): AnalyticsResponse {
  // Summary
  const summaryRow = summaryData.data?.[0] || {};
  const summary: AnalyticsSummary = {
    totalRequests: Number(summaryRow.totalRequests) || 0,
    totalErrors: Number(summaryRow.totalErrors) || 0,
    avgLatency: Number(summaryRow.avgLatency) || 0,
    uniqueUsers: Number(summaryRow.uniqueUsers) || 0,
  };

  // Time series
  const timeSeries: TimeSeriesPoint[] = (timeSeriesData.data || []).map(row => ({
    timestamp: new Date(row.ts as string).getTime(),
    requests: Number(row.requests) || 0,
    errors: Number(row.errors) || 0,
    avgLatency: Number(row.avgLatency) || 0,
    uniqueUsers: Number(row.uniqueUsers) || 0,
  }));

  // Breakdown
  const rawBreakdown = breakdownData.data || [];
  const totalBd = rawBreakdown.reduce((sum, r) => sum + (Number(r.count) || 0), 0);
  const breakdown: BreakdownItem[] = rawBreakdown.map(row => ({
    label: String(row.label || 'other'),
    count: Number(row.count) || 0,
    percentage: totalBd > 0 ? Math.round((Number(row.count) / totalBd) * 1000) / 10 : 0,
    avgLatency: Number(row.avgLatency) || 0,
    errorRate: Number(row.errorRate) || 0,
  }));

  // Top items
  const topItems: TopItem[] = (topData.data || []).map(row => ({
    label: String(row.label || ''),
    count: Number(row.count) || 0,
    avgLatency: Number(row.avgLatency) || 0,
    errorRate: Number(row.errorRate) || 0,
  }));

  return { timeSeries, summary, breakdown, topItems };
}

/** Empty analytics response (used when no backend is available) */
