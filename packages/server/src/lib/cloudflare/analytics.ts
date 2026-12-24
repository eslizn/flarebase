import { type DurableObjectFetchBinding } from './durable-pub-sub.js';
import { emptyAnalyticsResponse, type AnalyticsEventQuery, type AnalyticsLogEntry, type Analytics, type AnalyticsQuery, type AnalyticsResponse } from './analytics-data.js';
import { CloudflareLogsQueue } from './analytics-log-queue.js';
import {
  AE_DATASET, buildBreakdownSQL, buildOverviewSQL, buildTimeSeriesSQL, buildTopEndpointsSQL, escapeSql, transformAEResponse,
} from './analytics-sql.js';

interface AnalyticsDataset {
  writeDataPoint(point: { indexes: string[]; blobs: string[]; doubles: number[] }): void;
}

const logsActor = 'logs:main';

function recordEngineLog(dataset: AnalyticsDataset, entry: AnalyticsLogEntry): void {
  dataset.writeDataPoint({
    indexes: [entry.userId || 'anonymous'],
    // These positions are the persisted Analytics Engine dataset layout.
    blobs: [
      entry.method, entry.path, String(entry.status), entry.error || '',
      entry.category || '', entry.subcategory || '', entry.target1 || '', entry.target2 || '',
      entry.operation || '', entry.region || '',
    ],
    doubles: [
      entry.status, entry.duration, entry.timestamp || Date.now(),
      entry.requestSize || 0, entry.responseSize || 0, entry.resultCount || 0,
    ],
  });
}

function engineClient(accountId: string, apiToken: string, send: typeof fetch) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`;
  return async (sql: string) => {
    const response = await send(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'text/plain' },
      body: sql,
    });
    // Provider error bodies can include request data; do not copy them into logs.
    if (!response.ok) throw new Error(`Analytics Engine returned HTTP ${response.status}.`);
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)
      || body.data.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new Error('Analytics Engine returned invalid rows.');
    }
    return { data: body.data as Record<string, unknown>[] };
  };
}

async function queryEngineMetrics(
  execute: ReturnType<typeof engineClient>, params: AnalyticsQuery,
): Promise<AnalyticsResponse | undefined> {
  switch (params.metric) {
    case 'overview': {
      const [summary, timeSeries, breakdown, top] = await Promise.all(buildOverviewSQL(params).map(execute));
      return transformAEResponse(summary, timeSeries, breakdown, top);
    }
    case 'timeSeries': {
      const { data } = await execute(buildTimeSeriesSQL(params));
      return {
        ...emptyAnalyticsResponse(),
        timeSeries: data.map(row => ({
          timestamp: new Date(row.ts as string).getTime(),
          requests: Number(row.requests) || 0,
          errors: Number(row.errors) || 0,
          avgLatency: Number(row.avgLatency) || 0,
          uniqueUsers: Number(row.uniqueUsers) || 0,
        })),
      };
    }
    case 'breakdown': {
      const { data } = await execute(buildBreakdownSQL(params));
      const total = data.reduce((sum, row) => sum + (Number(row.count) || 0), 0);
      return {
        ...emptyAnalyticsResponse(),
        breakdown: data.map(row => ({
          label: String(row.label || 'other'),
          count: Number(row.count) || 0,
          percentage: total > 0 ? Math.round((Number(row.count) / total) * 1000) / 10 : 0,
          avgLatency: Number(row.avgLatency) || 0,
          errorRate: Number(row.errorRate) || 0,
        })),
      };
    }
    case 'topEndpoints': {
      const { data } = await execute(buildTopEndpointsSQL(params));
      return {
        ...emptyAnalyticsResponse(),
        topItems: data.map(row => ({
          label: String(row.label || ''),
          count: Number(row.count) || 0,
          avgLatency: Number(row.avgLatency) || 0,
          errorRate: Number(row.errorRate) || 0,
        })),
      };
    }
  }
  return undefined;
}

function metricQueryParams(params: AnalyticsQuery): URLSearchParams {
  const search = new URLSearchParams({
    range: params.range, metric: params.metric, groupBy: params.groupBy || 'hour',
    category: params.category || '', excludeCategory: params.excludeCategory || '',
  });
  if (params.start) search.set('start', params.start);
  if (params.end) search.set('end', params.end);
  return search;
}

function eventQueryParams(params: AnalyticsEventQuery): URLSearchParams {
  const search = new URLSearchParams({
    range: params.range, metric: params.metric, groupBy: params.groupBy, limit: params.limit,
  });
  for (const key of ['event', 'userId', 'cursor'] as const) {
    if (params[key]) search.set(key, params[key]);
  }
  if (params.excludeEvents?.length) {
    search.set('excludeEvents', params.excludeEvents.join(','));
  }
  return search;
}

async function readActorJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`Logs actor returned HTTP ${response.status}.`);
  return (await response.json()) as T;
}

/** Wires metrics to Analytics Engine with LogsDO fallback, and keeps custom events on LogsDO. */
export function cloudflareAnalytics<Id>(
  options: {
    dataset?: AnalyticsDataset;
    logs?: DurableObjectFetchBinding<Id>;
    accountId?: string;
    apiToken?: string;
    fetch?: typeof fetch;
  },
  execution?: { waitUntil(promise: Promise<unknown>): void },
): Analytics | undefined {
  const { dataset, logs, accountId, apiToken } = options;
  if (!dataset && !logs) return undefined;
  const actorFetch = logs ? (request: Request) => logs.get(logs.idFromName(logsActor)).fetch(request) : undefined;
  // Deliberately 0: Workers forbids sharing request-bound DO stubs/timers across requests,
  // and CloudflareLogsQueue.scheduledFlush microtask-batches writes within a single request.
  const queue = actorFetch && !dataset ? new CloudflareLogsQueue({ fetch: actorFetch }, execution, 0) : undefined;
  const queryEngine = dataset && accountId && /^[a-f0-9]{32}$/i.test(accountId) && apiToken
    ? engineClient(accountId, apiToken, options.fetch ?? fetch)
    : undefined;
  return {
    recordLog: dataset ? entry => recordEngineLog(dataset, entry) : entry => queue!.write(entry),
    ...(queryEngine || actorFetch ? { metrics: {
      async query(params: AnalyticsQuery) {
        if (queryEngine) {
          try {
            const metrics = await queryEngineMetrics(queryEngine, params);
            if (metrics) return metrics;
          } catch (error) {
            console.error('[Analytics] Analytics Engine query failed:', error);
          }
        }
        if (actorFetch) {
          try {
            const response = await actorFetch(new Request(`http://internal/internal/logs/query?${metricQueryParams(params)}`));
            return await readActorJson<AnalyticsResponse>(response);
          } catch (error) {
            console.error('[Analytics] Logs actor query failed:', error);
          }
        }
        return emptyAnalyticsResponse();
      },
      async oldestTimestamp(excludeCategory?: string) {
        if (queryEngine) {
          try {
            const exclude = excludeCategory ? ` WHERE blob5 != '${escapeSql(excludeCategory)}'` : '';
            const { data } = await queryEngine(`SELECT MIN(timestamp) as oldestTs FROM ${AE_DATASET}${exclude}`);
            const raw = data[0]?.oldestTs;
            if (!raw) return null;
            const timestamp = typeof raw === 'number' ? raw : new Date(String(raw)).getTime();
            return Number.isFinite(timestamp) ? timestamp : null;
          } catch (error) {
            console.error('[Analytics] Analytics Engine history query failed:', error);
          }
        }
        if (actorFetch) {
          try {
            const params = new URLSearchParams();
            if (excludeCategory) params.set('excludeCategory', excludeCategory);
            const response = await actorFetch(new Request(`http://internal/internal/logs/history?${params}`));
            const body = await readActorJson<{ oldestTimestamp?: unknown }>(response);
            return typeof body.oldestTimestamp === 'number' && Number.isFinite(body.oldestTimestamp)
              ? body.oldestTimestamp : null;
          } catch (error) {
            console.error('[Analytics] Logs actor history query failed:', error);
          }
        }
        return null;
      },
    } } : {}),
    ...(actorFetch ? { events: {
      async append(events) {
        const response = await actorFetch(new Request('http://internal/internal/events/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ events }),
        }));
        if (!response.ok) throw new Error(`Logs actor rejected custom events (HTTP ${response.status}).`);
      },
      async query(params: AnalyticsEventQuery) {
        const response = await actorFetch(new Request(`http://internal/internal/events/query?${eventQueryParams(params)}`));
        if (!response.ok) throw new Error(`Logs actor rejected event query (HTTP ${response.status}).`);
        return (await response.json()) as Record<string, unknown>;
      },
    } } : {}),
  };
}
