import type { WorkerBackground } from '../cloudflare/runtime-types.js';
import type {
  DbTrigger,
  FlareBaseConfig,
  FunctionActorProxy,
  FunctionDefinition,
  FunctionKvProxy,
  FunctionSqlProxy,
  RoomHandlerContext,
  RoomTableProxy,
} from '@flarebase/shared';
import { FlareBaseError, type ErrorResponse } from '@flarebase/shared';
import { TableRef, type FlatTableTransport } from '@flarebase/core';
import { createActorProxy } from '../actor-transport.js';
import { getOptionalAuthRecords } from '../auth-db.js';
import type { Env } from '../../types.js';
import { getObjectStorage } from '../worker-storage.js';
import { getEmailSender, getInternalKv } from '../worker-bindings.js';
import { buildInternalHandlerContext } from '../internal-request.js';
import { handlePrimaryD1Table } from '../d1-handler.js';
import { PRIMARY_BATCH_MAX_BODY_BYTES, primaryBatchBody, primaryFilterBatchBody } from '../primary-batch-contract.js';
import { resolvePublicRequestOrigin } from '../public-origin.js';
import { parseConfig } from '../runtime-config.js';
import { parseFlatLiveChannel, publishFlatLiveBroadcast } from '../database-live-emitter.js';
import { buildAdminAuthContext } from './admin-auth-context.js';
import {
  buildFunctionKvProxy,
  buildFunctionPushProxy,
  buildFunctionStorageProxy,
  buildFunctionVectorizeProxy,
} from './proxies.js';
import {
  getFunctionPluginName,
  getMiddlewareChain,
  getRegisteredFunctions,
  getRegistryName,
  matchRoute,
} from './registry.js';
import type {
  BuildFunctionContextOptions,
  DbTriggerBatchItem,
  FunctionAdminContext,
  FunctionContext,
  FunctionEmailProxy,
  FunctionStorageProxy,
  FunctionVectorizeProxy,
} from './types.js';

function escapeEmailHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textEmailToHtml(text: string): string {
  return `<pre style="font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; white-space: pre-wrap;">${escapeEmailHtml(text)}</pre>`;
}

// ─── Primary table transport ───

type InternalSearchRelatedTableRef<T = Record<string, unknown>> = TableRef<T> & {
  searchRelated(input: unknown): Promise<unknown>;
};

function buildPrimaryFunctionTable<T>(
  options: {
    env?: Env;
    executionCtx?: WorkerBackground;
    dbTriggerDepth?: number;
  },
  table: string,
): InternalSearchRelatedTableRef<T> {
  type Operation = Parameters<typeof handlePrimaryD1Table>[2];
  const call = async <R>(name: string, op: Operation, args?: { id?: string; query?: Record<string, string>; body?: unknown }) => {
    if (!options.env?.DB) throw new FlareBaseError(500, 'Single-database function context requires the DB binding.');
    const url = new URL(`http://internal/api/db/tables/${encodeURIComponent(name)}`);
    if (args?.id !== undefined) url.pathname += `/${encodeURIComponent(args.id)}`;
    for (const [key, value] of Object.entries(args?.query ?? {})) url.searchParams.set(key, value);
    const method = op.kind === 'update' ? 'PATCH' : op.kind === 'delete' ? 'DELETE'
      : op.kind === 'insert' || op.kind === 'batch' || op.kind === 'batch-by-filter' || op.kind === 'search-related'
        ? 'POST' : 'GET';
    let body: Record<string, unknown> | undefined;
    if (op.kind === 'insert' || op.kind === 'update') {
      if (!args?.body || typeof args.body !== 'object' || Array.isArray(args.body)) {
        throw new FlareBaseError(400, 'A record object is required.');
      }
      body = structuredClone(args.body) as Record<string, unknown>;
    }
    if ((op.kind === 'batch' || op.kind === 'batch-by-filter')
      && new TextEncoder().encode(JSON.stringify(op.input)).byteLength > PRIMARY_BATCH_MAX_BODY_BYTES) {
      throw new FlareBaseError(413, 'Batch request body exceeds 1 MiB.');
    }
    const context = buildInternalHandlerContext({
      env: options.env,
      request: new Request(url, { method }),
      body,
      executionCtx: options.executionCtx,
      dbTriggerDepth: options.dbTriggerDepth,
    });
    const response = await handlePrimaryD1Table(context, name, op);
    const payload = await response.json() as Record<string, unknown>;
    if (!response.ok) {
      const error = payload as Partial<ErrorResponse>;
      throw new FlareBaseError(response.status, error.message ?? 'Table operation failed.', error.data, error.slug);
    }
    return payload as R;
  };
  const transport: FlatTableTransport = {
    async requestTable<R>(...[name, kind, args]: Parameters<FlatTableTransport['requestTable']>) {
      if (kind === 'get' || kind === 'update' || kind === 'delete') {
        if (typeof args?.id !== 'string' || !args.id) throw new FlareBaseError(400, 'A record ID is required.');
        return call<R>(name, { kind, id: args.id }, args);
      }
      if (kind === 'batch') {
        const input = primaryBatchBody.safeParse(args?.body);
        if (!input.success) throw new FlareBaseError(400, input.error.issues[0].message);
        return call<R>(name, { kind, input: input.data }, args);
      }
      if (kind === 'batch-by-filter') {
        const input = primaryFilterBatchBody.safeParse(args?.body);
        if (!input.success) throw new FlareBaseError(400, input.error.issues[0].message);
        return call<R>(name, { kind, input: input.data }, args);
      }
      return call<R>(name, { kind }, args);
    },
  };
  const ref = new TableRef<T>(transport, table);
  Object.defineProperty(ref, 'searchRelated', {
    value: (input: unknown) => call(table, { kind: 'search-related', input }),
  });
  return ref as InternalSearchRelatedTableRef<T>;
}

function requirePrimaryD1(env: Env | undefined): D1Database {
  if (!env?.DB) {
    throw new FlareBaseError(
      500,
      'Primary D1 database binding (DB) is not available in this context.',
      undefined,
      'internal-error',
    );
  }
  return env.DB;
}

function prepareD1Statement(d1: D1Database, sql: string, params?: unknown[]): D1PreparedStatement {
  const statement = d1.prepare(sql);
  return params && params.length > 0 ? statement.bind(...params) : statement;
}

function buildFunctionSqlProxy(resolveD1: () => D1Database): FunctionSqlProxy {
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      const result = await prepareD1Statement(resolveD1(), sql, params).all<T>();
      return result.results ?? [];
    },
    async first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
      const result = await prepareD1Statement(resolveD1(), sql, params).first<T>();
      return result ?? null;
    },
    async run(sql: string, params?: unknown[]): Promise<{ changes: number; lastRowId?: number }> {
      const result = await prepareD1Statement(resolveD1(), sql, params).run();
      const meta = (result as { meta?: { changes?: number; last_row_id?: number } }).meta;
      const changes = typeof meta?.changes === 'number' ? meta.changes : 0;
      return typeof meta?.last_row_id === 'number'
        ? { changes, lastRowId: meta.last_row_id }
        : { changes };
    },
    async batch<T = Record<string, unknown>>(
      statements: Array<{ sql: string; params?: unknown[] }>,
    ): Promise<Array<{ results: T[] }>> {
      if (statements.length === 0) return [];
      const d1 = resolveD1();
      const prepared = statements.map(({ sql, params }) => prepareD1Statement(d1, sql, params));
      const responses = await d1.batch<T>(prepared);
      return responses.map((response) => ({ results: response.results ?? [] }));
    },
  };
}

/** Build the same trusted primary-D1 context for Room policy and actor callbacks. */
export function buildRoomHandlerContext(options: {
  env: Env;
  config?: FlareBaseConfig;
  executionCtx?: WorkerBackground;
  serviceKey?: string;
}): RoomHandlerContext {
  const push = buildFunctionPushProxy(undefined, options.serviceKey, options.env, options.executionCtx);
  const resolvedConfig = () => options.config ?? parseConfig(options.env);
  const auth = buildAdminAuthContext({
    resolveAuthRecords: () => getOptionalAuthRecords(options.env),
    serviceKey: options.serviceKey,
    internalKv: getInternalKv(options.env),
    env: options.env,
    executionCtx: options.executionCtx,
  });
  const sql = buildFunctionSqlProxy(() => requirePrimaryD1(options.env));
  return {
    admin: {
      table<T = Record<string, unknown>>(name: string): RoomTableProxy<T> {
        return buildPrimaryFunctionTable<T>(options, name);
      },
      get d1() {
        return requirePrimaryD1(options.env) as unknown as RoomHandlerContext['admin']['d1'];
      },
      sql,
      auth,
      kv(namespace: string): FunctionKvProxy {
        return buildFunctionKvProxy(
          namespace,
          resolvedConfig(),
          options.env,
          undefined,
          options.serviceKey,
        );
      },
      actor(name: string): FunctionActorProxy {
        return createActorProxy({
          name,
          env: options.env,
          config: resolvedConfig(),
        });
      },
      push: {
        async send(userId, payload) {
          await push.send(userId, payload);
        },
        async sendMany(userIds, payload) {
          await push.sendMany(userIds, payload);
        },
      },
      broadcast: (channel, event, data) => publishFlatLiveBroadcast(options.env, channel, event, data),
    },
  };
}

// ─── Full Function Context Builder ───

export function buildFunctionContext(options: BuildFunctionContextOptions): FunctionContext {
  let publicUrl = options.publicUrl;
  if (!publicUrl && options.env) {
    try {
      const requestOrigin = resolvePublicRequestOrigin(options.request);
      if (new URL(requestOrigin).hostname !== 'internal') publicUrl = requestOrigin;
    } catch {
      // Internal trigger requests do not always have a browser-facing origin.
    }
  }
  const adminAuthContext = buildAdminAuthContext({
    resolveAuthRecords: () => options.authRecords ?? getOptionalAuthRecords(options.env),
    serviceKey: options.serviceKey,
    workerUrl: options.workerUrl, // enables listUsers/createUser HTTP relay
    internalKv: options.internalKv ?? getInternalKv(options.env),
    env: options.env,
    executionCtx: options.executionCtx,
  });
  const sqlProxy = buildFunctionSqlProxy(() => requirePrimaryD1(options.env));
  const emailProvider = getEmailSender(options.config.email, options.env);
  const email: FunctionEmailProxy | undefined = emailProvider
    ? {
        supportsIdempotency: emailProvider.supportsIdempotency,
        async send(message) {
          const to = message.to.trim();
          const subject = message.subject.trim();
          if (!to) throw new Error('email.send() requires a recipient.');
          if (!subject) throw new Error('email.send() requires a subject.');
          const idempotencyKey = message.idempotencyKey?.trim();
          if (message.idempotencyKey !== undefined && !idempotencyKey) {
            throw new Error('email.send() idempotencyKey must not be empty.');
          }
          if (idempotencyKey && idempotencyKey.length > 256) {
            throw new Error('email.send() idempotencyKey must be at most 256 characters.');
          }
          const html = message.html ?? textEmailToHtml(message.text ?? '');
          return emailProvider.send({ to, subject, html, idempotencyKey });
        },
      }
    : undefined;
  // ─── context.admin — AdminFlareBase-shaped internal proxy ───
  const admin: FunctionAdminContext = {
    table: <T = Record<string, unknown>>(name: string) => buildPrimaryFunctionTable<T>(options, name),
    get d1(): D1Database {
      return requirePrimaryD1(options.env);
    },
    sql: sqlProxy,
    auth: adminAuthContext,
    async broadcast(
      channel: string,
      event: string,
      payload?: Record<string, unknown>,
    ): Promise<void> {
      const target = parseFlatLiveChannel(channel);
      if (!target || target.kind === 'records') {
        throw new FlareBaseError(400, 'Broadcasts require a custom Live channel.');
      }
      if (options.env?.DATABASE_LIVE) {
        await publishFlatLiveBroadcast(options.env, channel, event, payload);
        return;
      }
      if (options.workerUrl && options.serviceKey) {
        // HTTP route: POST /api/db/broadcast → Worker → DatabaseLiveDO
        const res = await fetch(`${options.workerUrl}/api/db/broadcast`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-FlareBase-Service-Key': options.serviceKey,
          },
          body: JSON.stringify({ channel, event, payload: payload ?? {} }),
        });
        if (!res.ok) throw new Error(`client.broadcast() failed: ${res.status}`);
        return;
      }
      throw new Error(
        'admin.broadcast() requires workerUrl. Pass workerUrl to buildFunctionContext().',
      );
    },

    // Inter-function calls
    functions: {
      async call(name: string, data?: unknown): Promise<unknown> {
        const MAX_CALL_DEPTH = 5;
        const currentDepth = options.callDepth ?? 0;
        if (currentDepth >= MAX_CALL_DEPTH) {
          throw new Error(
            `Function call depth exceeded (max ${MAX_CALL_DEPTH}). Possible circular call: ${name}`,
          );
        }

        if (options.env) {
          const matched = matchRoute(name, 'POST', { decodeParams: false });
          if (!matched) {
            throw new Error(`Function call '${name}' failed`);
          }

          const safeName = name.split('/').map(encodeURIComponent).join('/');
          const nestedRequest = new Request(
            `${options.workerUrl ?? 'http://internal'}/api/functions/${safeName}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(options.serviceKey ? { 'X-FlareBase-Service-Key': options.serviceKey } : {}),
                'X-FlareBase-Call-Depth': String(currentDepth + 1),
              },
              body: JSON.stringify(data ?? {}),
            },
          );
          const nestedCtx = buildFunctionContext({
            ...options,
            request: nestedRequest,
            publicUrl,
            params: matched.params,
            pluginName: getFunctionPluginName(options.config, matched.route.name, matched.route.definition),
            callDepth: currentDepth + 1,
          });

          const middlewares = getMiddlewareChain(matched.route.name);
          for (const middleware of middlewares) {
            await middleware(nestedCtx);
          }

          const result = await matched.route.definition.handler(nestedCtx);
          if (result instanceof Response) {
            if (result.status === 204) return null;
            const contentType = result.headers.get('content-type') ?? '';
            if (contentType.includes('application/json')) {
              return result.json();
            }
            return result.text();
          }
          return result ?? null;
        }

        if (options.workerUrl && options.serviceKey) {
          // HTTP route: POST /api/functions/{name} → Worker → function handler
          const safeName = name.split('/').map(encodeURIComponent).join('/');
          const res = await fetch(`${options.workerUrl}/api/functions/${safeName}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-FlareBase-Service-Key': options.serviceKey,
              'X-FlareBase-Call-Depth': String(currentDepth + 1),
            },
            body: JSON.stringify(data ?? {}),
          });
          if (!res.ok) {
            const err = (await res
              .json()
              .catch(() => ({ message: `Function call '${name}' failed` }))) as { message: string };
            throw new Error(err.message);
          }
          return res.json();
        }
        throw new Error(
          'admin.functions.call() requires workerUrl. Pass workerUrl to buildFunctionContext().',
        );
      },
    },

    // KV / Vectorize proxies
    kv(namespace: string): FunctionKvProxy {
      return buildFunctionKvProxy(
        namespace,
        options.config,
        options.env,
        options.workerUrl,
        options.serviceKey,
      );
    },
    vector(index: string): FunctionVectorizeProxy {
      return buildFunctionVectorizeProxy(
        index,
        options.config,
        options.env,
        options.workerUrl,
        options.serviceKey,
      );
    },
    actor(name: string): FunctionActorProxy {
      return createActorProxy({
        name,
        env: options.env,
        config: options.config,
        callDepth: options.callDepth,
        callChain: options.actorCallChain,
      });
    },

    // Push notification management
    push: buildFunctionPushProxy(options.workerUrl, options.serviceKey, options.env, options.executionCtx),
  };

  const background = options.executionCtx;
  const ctx: FunctionContext = {
    waitUntil(promise) {
      if (background) {
        background.waitUntil(promise);
        return;
      }
      // A manually built context may not have a Workers execution context.
      // Observing the promise prevents an unhandled rejection while allowing
      // the handler to return without awaiting the background work.
      void promise.catch(() => {});
    },
    request: options.request,
    auth: options.auth,
    serviceKey: options.serviceKeyInfo ?? null,
    admin,
    ...(options.env ? { env: options.env as unknown as Record<string, unknown> } : {}),
    ...(email ? { email } : {}),
    params: options.params ?? {},
  };

  if (options.data) ctx.data = options.data;

  // Storage injection — use provided proxy or auto-build from the storage port
  if (options.storage !== undefined && options.storage !== null) {
    ctx.storage = options.storage as FunctionStorageProxy;
  } else if (options.env?.STORAGE) {
    ctx.storage = buildFunctionStorageProxy(
      getObjectStorage(options.env),
      'default',
      options.env,
      publicUrl ?? options.workerUrl,
    );
  }

  // Analytics injection — optional
  if (options.analytics !== undefined) {
    ctx.analytics = options.analytics;
  }

  // Plugin config injection
  if (options.pluginName && options.config.plugins) {
    const matchedPlugin = options.config.plugins.find((p) => p.name === options.pluginName);
    if (matchedPlugin) {
      ctx.pluginConfig = matchedPlugin.config;
    }
  }

  if (options.triggerInfo) ctx.trigger = options.triggerInfo;

  return ctx;
}

/** Emit a committed table mutation through the common trigger dispatcher. */
export async function executeDbTriggers(
  table: string,
  event: 'insert' | 'update' | 'delete',
  data: { before?: Record<string, unknown>; after?: Record<string, unknown> },
  contextOptions: Omit<BuildFunctionContextOptions, 'data' | 'request' | 'auth'>,
): Promise<void> {
  await executeDbTriggerBatch([{ table, event, data }], contextOptions);
}

export const DB_TRIGGER_BATCH_MAX_CONCURRENCY = 8;


/**
 * Execute one committed mutation's DB-trigger rows under one bounded owner.
 *
 * The registry is snapshotted once per source mutation. Rows run in at most
 * eight lanes while matching functions for one row retain registration order.
 * Failures remain best-effort and are never retried.
 */
export async function executeDbTriggerBatch(
  items: readonly DbTriggerBatchItem[],
  contextOptions: Omit<BuildFunctionContextOptions, 'data' | 'request' | 'auth'>,
): Promise<void> {
  if (items.length === 0) return;

  const functionsByEvent = new Map<
    string,
    Array<{ name: string; definition: FunctionDefinition }>
  >();
  for (const [key, definition] of getRegisteredFunctions()) {
    if (definition.trigger.type !== 'db') continue;
    const trigger = definition.trigger as DbTrigger;
    const eventKey = `${trigger.table}\u0000${trigger.event}`;
    const matching = functionsByEvent.get(eventKey) ?? [];
    matching.push({ name: getRegistryName(key, definition), definition });
    functionsByEvent.set(eventKey, matching);
  }

  const admittedRows = items.flatMap((item) => {
    const functions = functionsByEvent.get(`${item.table}\u0000${item.event}`);
    return functions && functions.length > 0 ? [{ item: { ...item, data: structuredClone(item.data) }, functions }] : [];
  });
  if (admittedRows.length === 0) return;

  const dummyRequest = new Request('http://internal/trigger', { method: 'POST' });
  let nextRowIndex = 0;

  const drainLane = async (): Promise<void> => {
    while (nextRowIndex < admittedRows.length) {
      const rowIndex = nextRowIndex;
      nextRowIndex += 1;
      const { item, functions } = admittedRows[rowIndex];
      for (const { name, definition } of functions) {
        try {
          const pluginName = getFunctionPluginName(contextOptions.config, name, definition);
          const ctx = buildFunctionContext({
            ...contextOptions,
            request: dummyRequest,
            auth: null,
            data: structuredClone(item.data),
            pluginName: pluginName ?? contextOptions.pluginName,
            triggerInfo: {
              table: item.table,
              event: item.event,
            },
          });
          await definition.handler(ctx);
        } catch (err) {
          // Best-effort — log and continue
          console.error(
            `[FlareBase] DB trigger '${name}' (${item.table}:${item.event}) failed:`,
            err,
          );
        }
      }
    }
  };

  const laneCount = Math.min(DB_TRIGGER_BATCH_MAX_CONCURRENCY, admittedRows.length);
  await Promise.all(Array.from({ length: laneCount }, () => drainLane()));
}
