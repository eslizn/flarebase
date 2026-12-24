import { requireInternalKv } from '../../lib/worker-bindings.js';
import { KV_READ_CONCURRENCY, mapWithConcurrency } from '../../lib/concurrency.js';
import { evaluatePrimaryTableRule } from '../../lib/primary-table-rules.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { bodyLimit } from 'hono/body-limit';
import { FlareBaseError, getTableAccess, resolveDatabaseTables, type AuthContext } from '@flarebase/shared';
import { assertMenuTableAccess } from '../../lib/admin-menu-runtime.js';
import { getRegisteredFunctions, getRegistryName } from '../../lib/functions.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { importPrimaryD1Records } from '../../lib/d1-handler.js';
import { PRIMARY_BATCH_MAX_BODY_BYTES } from '../../lib/primary-batch-contract.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { RATE_LIMIT_DEFAULTS } from '../../middleware/rate-limit.js';
import { fetchRecentLogsFromDo, getLogStatusCode, matchesLogLevel, assertFlatAdminQuery } from './shared.js';

const BUILT_IN_RATE_LIMIT_GROUPS = [
  'global',
  'db',
  'storage',
  'functions',
  'auth',
  'authSignin',
  'authSignup',
  'events',
] as const;

const DEFAULT_RATE_LIMIT_BINDING = {
  limit: 10_000_000,
  period: 60 as const,
};

function buildRateLimitSummary(config: ReturnType<typeof parseConfig>) {
  const configured = config.rateLimiting ?? {};
  const entries: Array<{
    group: string;
    requests: number;
    window: string;
    binding: {
      enabled: boolean;
      limit?: number;
      period?: number;
      source: 'default' | 'override' | 'disabled' | 'custom';
    } | null;
  }> = [];
  const seen = new Set<string>();
  const formatWindow = (window: string | number | undefined, fallbackSec: number) => {
    if (typeof window === 'number') return `${window}s`;
    return window ?? `${fallbackSec}s`;
  };

  for (const group of BUILT_IN_RATE_LIMIT_GROUPS) {
    const groupConfig = configured[group];
    const fallback = RATE_LIMIT_DEFAULTS[group] ?? RATE_LIMIT_DEFAULTS.global;
    const bindingConfig = groupConfig?.binding;

    entries.push({
      group,
      requests: groupConfig?.requests ?? fallback.requests,
      window: formatWindow(groupConfig?.window, fallback.windowSec),
      binding: bindingConfig?.enabled === false
        ? { enabled: false, source: 'disabled' }
        : {
            enabled: true,
            limit: bindingConfig?.limit ?? DEFAULT_RATE_LIMIT_BINDING.limit,
            period: bindingConfig?.period ?? DEFAULT_RATE_LIMIT_BINDING.period,
            source: bindingConfig ? 'override' : 'default',
          },
    });
    seen.add(group);
  }

  for (const [group, groupConfig] of Object.entries(configured)) {
    if (seen.has(group) || !groupConfig) continue;
    const bindingConfig = groupConfig.binding;

    entries.push({
      group,
      requests: groupConfig.requests,
      window: formatWindow(groupConfig.window, RATE_LIMIT_DEFAULTS.global.windowSec),
      binding: bindingConfig
        ? (
            bindingConfig.enabled === false
              ? { enabled: false, source: 'disabled' as const }
              : {
                  enabled: true,
                  limit: bindingConfig.limit,
                  period: bindingConfig.period ?? DEFAULT_RATE_LIMIT_BINDING.period,
                  source: 'custom' as const,
                }
          )
        : null,
    });
  }

  return entries;
}

export function registerAdminDataToolsRoutes(api: RelaxedInstance<HonoEnv>): void {
  // ─── Batch Import API ───

  api.use('/tables/:name/import', bodyLimit({
    maxSize: PRIMARY_BATCH_MAX_BODY_BYTES,
    onError: (c) => c.json({ code: 413, message: 'Import request body exceeds 1 MiB.' }, 413),
  }));

  // POST /admin/api/data/tables/:name/import — batch import records
  const adminImportTable = createRoute({
    operationId: 'adminImportTable',
    method: 'post',
    path: '/tables/{name}/import',
    tags: ['admin'],
    summary: 'Batch import records into a table',
    request: {
      params: z.object({ name: z.string() }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              records: z.array(z.record(z.string(), z.unknown())).min(1).max(1000),
              mode: z.enum(['create', 'upsert']).optional(),
            }).strict(),
          },
        },
        required: true,
      },
    },
    responses: {
      413: { description: 'Import request too large', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
      200: { description: 'Import result', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminImportTable, async (c) => {
    assertFlatAdminQuery(c.req.url);
    const tableName = c.req.param('name')!;
    const menuId = c.req.query('menu');
    if (menuId) {
      assertMenuTableAccess(parseConfig(c.env), menuId, tableName, 'import');
    }
    const { records, mode } = await c.req.json<{ records: Record<string, unknown>[]; mode?: 'create' | 'upsert' }>();
    const result = await importPrimaryD1Records(c.env, tableName, records, mode === 'upsert');
    return c.json({ ...result, total: records.length });
  });

  // ─── Rules Test API ───

  const adminRuleInput = z.object({
    table: z.string().min(1),
    auth: z.record(z.string(), z.unknown()).nullable(),
    record: z.record(z.string(), z.unknown()).optional(),
    operations: z.array(z.enum(['read', 'insert', 'update', 'delete'])).min(1).max(4),
  }).strict();

  // POST /admin/api/data/rules-test — evaluate table rules with simulated auth context
  const adminRulesTest = createRoute({
    operationId: 'adminRulesTest',
    method: 'post',
    path: '/rules-test',
    tags: ['admin'],
    summary: 'Evaluate access rules with simulated auth context',
    request: {
      body: {
        content: {
          'application/json': {
            schema: adminRuleInput,
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Rules test results', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminRulesTest, async (c) => {
    assertFlatAdminQuery(c.req.url);
    const body = await c.req.json<z.infer<typeof adminRuleInput>>();
    const config = parseConfig(c.env);
    const tables = resolveDatabaseTables(config);
    if (!Object.hasOwn(tables, body.table)) {
      throw new FlareBaseError(404, `Table '${body.table}' not found.`, undefined, 'not-found');
    }
    const access = getTableAccess(tables[body.table]);
    const release = config.release === true;
    const results = await Promise.all(body.operations.map(async (operation) => {
      const rule = access?.[operation];
      return {
        operation,
        allowed: await evaluatePrimaryTableRule(rule, release, operation, body.auth as AuthContext | null, body.record ?? {}),
        rule: typeof rule === 'function'
          ? `access.${operation}()`
          : rule === undefined
            ? `(no rule defined — ${release ? 'denied in release mode' : 'allowed in dev mode'})`
            : `access.${operation} = ${String(rule)}`,
      };
    }));
    return c.json({ results });
  });

  // ─── Functions List API ───

  // GET /admin/api/data/functions — list registered functions from config
  const adminListFunctions = createRoute({
    operationId: 'adminListFunctions',
    method: 'get',
    path: '/functions',
    tags: ['admin'],
    summary: 'List registered functions from config',
    responses: {
      200: { description: 'Functions list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminListFunctions, (c) => {
    // Functions are discovered from the registry populated at startup from
    // ./functions (file-system routing) and plugins, not from config keys.
    const entries = new Map<string, { path: string; methods: Set<string>; type: string; auth?: string }>();
    for (const [key, def] of getRegisteredFunctions()) {
      const name = getRegistryName(key, def);
      if (name.startsWith('__hook__/')) continue;
      const trigger = def.trigger as unknown as { type: string; method?: string; path?: string };
      const path = trigger.type === 'http'
        ? String(trigger.path ?? name).trim().replace(/^\/+|\/+$/g, '')
        : name;
      const id = `${trigger.type}:${path}`;
      const entry = entries.get(id) ?? { path, methods: new Set<string>(), type: trigger.type };
      if (trigger.type === 'http') entry.methods.add((trigger.method || '*').toUpperCase());
      entries.set(id, entry);
    }
    const functions = [...entries.values()]
      .map(({ path, methods, type }) => ({
        path,
        methods: type === 'http'
          ? (methods.has('*') ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] : [...methods])
          : [],
        type,
      }))
      .sort((l, r) => l.path.localeCompare(r.path));
    return c.json({ functions });
  });

  // ─── Config Info API ───

  // GET /admin/api/data/config-info — environment and config overview
  const adminGetConfigInfo = createRoute({
    operationId: 'adminGetConfigInfo',
    method: 'get',
    path: '/config-info',
    tags: ['admin'],
    summary: 'Get environment and config overview',
    responses: {
      200: { description: 'Config info', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetConfigInfo, (c) => {
    try {
      const config = parseConfig(c.env);

      const database = { tableCount: Object.keys(resolveDatabaseTables(config)).length };

      const storageConfig = config.storage ?? {} as Record<string, unknown>;
      const buckets = Object.keys((storageConfig as Record<string, unknown>).buckets ?? {});

      // Key identifiers are display metadata; never include any part of a secret.
      const serviceKeyList = (config.serviceKeys?.keys ?? []).map(({ kid }) => kid);
      const serviceKeyCount = serviceKeyList.length;

      // Native resources
      const kvNamespaces = Object.keys(config.kv ?? {});
      const vectorizeIndexes = Object.keys(config.vectorize ?? {});
      const rateLimiting = buildRateLimitSummary(config);

      return c.json({
        release: config.release ?? false,
        database,
        storageBuckets: buckets,
        serviceKeyCount,
        serviceKeys: serviceKeyList,
        bindings: {
          kv: kvNamespaces,
          vectorize: vectorizeIndexes,
        },
        auth: {
          providers: config.auth?.allowedOAuthProviders ?? [],
          anonymousAuth: config.auth?.anonymousAuth ?? false,
        },
        miniPrograms: {
          wechat: Boolean(config.auth?.miniPrograms?.wechat?.enabled),
        },
        rateLimiting,
      });
    } catch {
      return c.json({
        release: false,
        database: { tableCount: 0 },
        storageBuckets: [],
        serviceKeyCount: 0,
        bindings: { kv: [], vectorize: [] },
        auth: { providers: [], anonymousAuth: false },
        miniPrograms: { wechat: false },
        rateLimiting: [],
      });
    }
  });

  // ─── Recent Logs API (enhanced polling for real-time) ───

  // GET /admin/api/data/logs/recent — recent request logs with filtering
  const adminGetRecentLogs = createRoute({
    operationId: 'adminGetRecentLogs',
    method: 'get',
    path: '/logs/recent',
    tags: ['admin'],
    summary: 'Get recent request logs with filtering',
    responses: {
      200: { description: 'Recent logs', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetRecentLogs, async (c) => {
    const limit = parseInt(c.req.query('limit') || '100', 10);
    const level = c.req.query('level') || '';
    const pathFilter = c.req.query('path') || '';
    const category = c.req.query('category') || '';

    try {
      const doLogs = await fetchRecentLogsFromDo(c.env, { limit, level, pathFilter, category });
      if (doLogs !== null) {
        return c.json({ logs: doLogs, total: doLogs.length });
      }

      const kv = requireInternalKv(c.env);
      const list = await kv.list({ prefix: 'log:', limit: Math.min(limit, 200) });
      const fetchedLogs = await mapWithConcurrency(
        list.keys,
        KV_READ_CONCURRENCY,
        (key) => kv.getJson(key),
      );
      let logs: Array<Record<string, unknown>> = fetchedLogs.filter(
        (value): value is Record<string, unknown> => Boolean(value),
      );

      // Apply filters
      if (level) {
        logs = logs.filter((log) => {
          return matchesLogLevel(getLogStatusCode(log), level);
        });
      }

      if (pathFilter) {
        logs = logs.filter((log) => String(log.path ?? '').includes(pathFilter));
      }

      if (category) {
        logs = logs.filter((log) => String(log.category ?? '').toLowerCase() === category.toLowerCase());
      }

      return c.json({ logs, total: logs.length });
    } catch {
      return c.json({ logs: [], total: 0 });
    }
  });
}
