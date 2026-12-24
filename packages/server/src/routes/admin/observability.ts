import { requireInternalKv, getAnalytics } from '../../lib/worker-bindings.js';
import { KV_READ_CONCURRENCY, mapWithConcurrency } from '../../lib/concurrency.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import {
  resolveAdminExtensions,
  resolveAdminI18n,
  resolveAdminMenu,
  resolveDatabaseTables,
} from '@flarebase/shared';
import { parseConfig } from '../../lib/runtime-config.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import {
  type MonitoringStats,
  fetchRecentLogsFromDo,
  getLogStatusCode,
  matchesLogLevel,
  getAuthDb,
  assertFlatAdminQuery,
} from './shared.js';

export function registerAdminObservabilityRoutes(
  api: RelaxedInstance<HonoEnv>,
  deps: {
    fetchUnifiedMonitoringStats: (env: Env) => Promise<MonitoringStats & {
      databaseLive: MonitoringStats;
      rooms: MonitoringStats;
    }>;
  },
): void {
  const { fetchUnifiedMonitoringStats } = deps;

  // ─── Schema API ───

  // GET /admin/api/data/schema — full schema structure from config
  const adminGetSchema = createRoute({
    operationId: 'adminGetSchema',
    method: 'get',
    path: '/schema',
    tags: ['admin'],
    summary: 'Get full schema structure from config',
    responses: {
      400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
      200: { description: 'Schema', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetSchema, (c) => {
    assertFlatAdminQuery(c.req.url);
    const config = parseConfig(c.env);
    const tables = resolveDatabaseTables(config);
    const pluginByTable = new Map<string, string>();
    for (const plugin of config.plugins ?? []) {
      if (!plugin?.tables || typeof plugin.tables !== 'object') continue;
      for (const tableName of Object.keys(plugin.tables)) {
        pluginByTable.set(tableName.toLowerCase(), plugin.name);
      }
    }
    const schema = Object.fromEntries(Object.entries(tables).map(([name, table]) => {
      const isAppTable = Object.hasOwn(config.database?.tables ?? {}, name);
      const pluginName = isAppTable ? undefined : pluginByTable.get(name.toLowerCase());
      return [name, {
        fields: table.schema ?? {},
        storage: table.storage ?? 'd1',
        indexes: table.indexes ?? [],
        fts: table.fts ?? [],
        ...(!isAppTable ? { managedByPlugin: true, ...(pluginName ? { pluginName } : {}) } : {}),
      }];
    }));
    const menu = resolveAdminMenu(config);
    const extensions = resolveAdminExtensions(config);
    const i18n = resolveAdminI18n(config);
    return c.json({
      schema,
      menu,
      extensions: {
        enabled: extensions.enabled,
        basePath: extensions.basePath,
        modules: extensions.modules,
      },
      i18n,
    });
  });

  // ─── Logs API ───

  // GET /admin/api/data/logs — request logs (from KV, M10 logger)
  const adminGetLogs = createRoute({
    operationId: 'adminGetLogs',
    method: 'get',
    path: '/logs',
    tags: ['admin'],
    summary: 'Get request logs',
    responses: {
      200: { description: 'Logs', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetLogs, async (c) => {
    const limit = parseInt(c.req.query('limit') || '50', 10);
    const prefix = c.req.query('prefix') || 'log:';
    const level = c.req.query('level') || '';
    const pathFilter = c.req.query('path') || '';
    const category = c.req.query('category') || '';

    try {
      const doLogs = await fetchRecentLogsFromDo(c.env, { limit, level, pathFilter, category });
      if (doLogs !== null) {
        return c.json({ logs: doLogs, cursor: null });
      }

      const kv = requireInternalKv(c.env);
      const list = await kv.list({ prefix, limit });
      const fetchedLogs = await mapWithConcurrency(
        list.keys,
        KV_READ_CONCURRENCY,
        (key) => kv.getJson(key),
      );
      let logs: Array<Record<string, unknown>> = fetchedLogs.filter(
        (value): value is Record<string, unknown> => Boolean(value),
      );

      if (level) {
        logs = logs.filter((log) => matchesLogLevel(getLogStatusCode(log), level));
      }

      if (pathFilter) {
        logs = logs.filter((log) => String(log.path ?? '').includes(pathFilter));
      }

      if (category) {
        logs = logs.filter((log) => String(log.category ?? '').toLowerCase() === category.toLowerCase());
      }

      return c.json({ logs, cursor: list.cursor ?? null });
    } catch {
      return c.json({ logs: [], cursor: null });
    }
  });

  // ─── Monitoring API ───

  // GET /admin/api/data/monitoring — live monitoring stats
  const adminGetMonitoring = createRoute({
    operationId: 'adminGetMonitoring',
    method: 'get',
    path: '/monitoring',
    tags: ['admin'],
    summary: 'Get live monitoring stats',
    responses: {
      200: { description: 'Monitoring stats', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetMonitoring, async (c) => {
    return c.json(await fetchUnifiedMonitoringStats(c.env));
  });

  // ─── Analytics API ───

  // GET /admin/api/data/analytics — analytics dashboard data
  const adminGetAnalytics = createRoute({
    operationId: 'adminGetAnalytics',
    method: 'get',
    path: '/analytics',
    tags: ['admin'],
    summary: 'Get analytics dashboard data',
    request: {
      query: z.object({
        range: z.string().optional().openapi({ description: 'Time range (e.g. 1h, 6h, 24h, 7d, 30d)', example: '24h' }),
        category: z.string().optional().openapi({ description: 'Filter by category', example: 'db' }),
        metric: z.string().optional().openapi({ description: 'Metric type (overview, timeSeries, breakdown, topEndpoints)', example: 'overview' }),
        groupBy: z.string().optional().openapi({ description: 'Optional group-by override (minute, tenMinute, hour, day)', example: 'hour' }),
        start: z.string().optional().openapi({ description: 'Custom ISO start time' }),
        end: z.string().optional().openapi({ description: 'Custom ISO end time' }),
        excludeCategory: z.string().optional().openapi({ description: 'Exclude a category from the result set', example: 'admin' }),
      }),
    },
    responses: {
      200: { description: 'Analytics data', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetAnalytics, async (c) => {
    const range = c.req.query('range') || '24h';
    const category = c.req.query('category') || '';
    const metric = c.req.query('metric') || 'overview';
    const start = c.req.query('start') || undefined;
    const end = c.req.query('end') || undefined;
    const excludeCategory = c.req.query('excludeCategory') || undefined;

    const { executeAnalyticsQuery, resolveAnalyticsGroupBy } = await import('../../lib/analytics-query.js');
    const groupBy = resolveAnalyticsGroupBy(range, start, end, c.req.query('groupBy') || undefined);

    const result = await executeAnalyticsQuery(getAnalytics(c.env), { range, category, metric, groupBy, start, end, excludeCategory });
    return c.json(result);
  });

  // GET /admin/api/data/analytics/events — proxy custom events query for admin dashboard
  const adminGetAnalyticsEvents = createRoute({
    operationId: 'adminGetAnalyticsEvents',
    method: 'get',
    path: '/analytics/events',
    tags: ['admin'],
    summary: 'Query analytics events for admin dashboard',
    responses: {
      200: { description: 'Events data', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  const AUTH_SYSTEM_EVENTS = ['signup', 'signin', 'signout', 'password_reset', 'oauth'];

  api.openapi(adminGetAnalyticsEvents, async (c) => {
    const range = c.req.query('range') || '24h';
    const type = c.req.query('type') || '';
    const event = (c.req.query('event') || '').trim();
    const userId = c.req.query('userId') || '';
    const metric = c.req.query('metric') || 'list';
    const groupBy = c.req.query('groupBy') || 'hour';
    const limit = c.req.query('limit') || '100';
    const cursor = c.req.query('cursor') || '';

    const { queryAnalyticsEvents } = await import('../../lib/analytics-query.js');
    const result = await queryAnalyticsEvents(getAnalytics(c.env), {
      range,
      event: event || (type && type !== 'all' && type !== 'custom' ? type : undefined),
      excludeEvents: !event && type === 'custom' ? AUTH_SYSTEM_EVENTS : undefined,
      userId,
      metric,
      groupBy,
      limit,
      cursor,
    });
    return c.json(result);
  });

  // ─── Overview API ───

  // GET /admin/api/data/overview — project overview for dashboard home
  const adminGetOverview = createRoute({
    operationId: 'adminGetOverview',
    method: 'get',
    path: '/overview',
    tags: ['admin'],
    summary: 'Get project overview for dashboard home',
    request: {
      query: z.object({
        range: z.string().optional().openapi({ description: 'Time range (e.g. 1h, 6h, 24h, 7d, 30d)', example: '24h' }),
        groupBy: z.string().optional().openapi({ description: 'Optional group-by override (minute, tenMinute, hour, day)', example: 'hour' }),
      }),
    },
    responses: {
      200: { description: 'Overview data', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetOverview, async (c) => {
    const { executeAnalyticsQuery, resolveAnalyticsGroupBy, resolveOverviewAutoRange } = await import('../../lib/analytics-query.js');
    const requestedRange = c.req.query('range');
    const effectiveRange =
      requestedRange === '1h' || requestedRange === '6h' || requestedRange === '24h'
        ? requestedRange
        : await resolveOverviewAutoRange(getAnalytics(c.env));
    const groupBy = resolveAnalyticsGroupBy(effectiveRange, undefined, undefined, c.req.query('groupBy') || undefined);

    const [userCountResult, configResult, analyticsResult, liveStatsResult] = await Promise.allSettled([
      // User count from D1
      (async () => {
        await getAuthDb(c).ensureAuthSchema();
        return getAuthDb(c).countUsers();
      })(),
      // Config info (tables, buckets, auth providers)
      (async () => {
        const config = parseConfig(c.env);
        const totalTables = Object.keys(resolveDatabaseTables(config)).length;
        const storageConfig = config.storage ?? {} as Record<string, unknown>;
        const buckets = Object.keys((storageConfig as Record<string, unknown>).buckets ?? {});
        const serviceKeyCount = config.serviceKeys?.keys.length ?? 0;
        const providers = [...(config.auth?.allowedOAuthProviders ?? [])];
        if (config.auth?.miniPrograms?.wechat?.enabled && !providers.includes('wechat-mp')) {
          providers.push('wechat-mp');
        }
        return {
          totalTables,
          storageBuckets: buckets,
          serviceKeyCount,
          authProviders: providers,
        };
      })(),
      // Analytics summary
      executeAnalyticsQuery(getAnalytics(c.env), { range: effectiveRange, category: '', metric: 'overview', groupBy }),
      fetchUnifiedMonitoringStats(c.env),
    ]);

    const totalUsers = userCountResult.status === 'fulfilled' ? userCountResult.value : 0;
    const config = configResult.status === 'fulfilled' ? configResult.value : {
      totalTables: 0, storageBuckets: [], serviceKeyCount: 0, authProviders: [],
    };
    const analytics = analyticsResult.status === 'fulfilled' ? analyticsResult.value : {
      summary: { totalRequests: 0, totalErrors: 0, avgLatency: 0, uniqueUsers: 0 },
      timeSeries: [],
      breakdown: [],
      topItems: [],
    };
    const live = liveStatsResult.status === 'fulfilled'
      ? liveStatsResult.value as { activeConnections: number; channels: number }
      : { activeConnections: 0, channels: 0 };

    return c.json({
      project: {
        totalUsers,
        totalTables: config.totalTables,
        storageBuckets: config.storageBuckets,
        serviceKeyCount: config.serviceKeyCount,
        authProviders: config.authProviders,
        liveConnections: live.activeConnections,
        liveChannels: live.channels,
      },
      traffic: {
        appliedRange: effectiveRange,
        summary: analytics.summary,
        timeSeries: analytics.timeSeries,
        breakdown: analytics.breakdown,
        topItems: analytics.topItems,
      },
    });
  });
}
