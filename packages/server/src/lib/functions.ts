/**
 * App Functions runtime — context builder and function registry.
 *
 * Functions execute with injected context:
 *   - `admin`     — AdminFlareBase-compatible SDK instance
 *   - `auth`     — current user info (from request JWT)
 *   - `storage`  — optional R2 storage client
 *   - `analytics`— optional analytics adapter
 *   - `data`     — trigger event data (DB triggers: before/after)
 *   - `request`  — raw HTTP request (HTTP triggers)
 */
import type { WorkerBackground } from './cloudflare/runtime-types.js';
// @cloudflare/workers-types registered in tsconfig.json "types".
// Importing them from the module directly causes type incompatibility
// because TypeScript treats the global ambient type and the module
// export as distinct types (Request.headers missing getSetCookie, etc.).
import * as authView from './auth-view.js';
import type {
  AdminAuthContext,
  FlareBaseConfig,
  FunctionActorProxy,
  FunctionActorStub,
  FunctionKvProxy,
  FunctionSqlProxy,
  RoomHandlerContext,
  RoomTableProxy,
  UpsertExternalIdentityInput,
} from '@flarebase/shared';
import type {
  FunctionDefinition,
  FunctionTrigger,
  DbTrigger,
  AuthTrigger,
  StorageTrigger,
  ScheduleTrigger,
  HttpTrigger,
  PluginInstance,
} from '@flarebase/shared';
import { getOptionalAuthRecords, resolveAuthDb, type AuthDb } from './auth-db.js';
import { createActorProxy } from './actor-transport.js';
import {
  getUserByExternalIdentity as lookupUserByExternalIdentity,
  upsertExternalIdentity as upsertUserExternalIdentity,
} from './auth-external-identity.js';
import { createSessionAndTokens } from './auth-session-issuer.js';
import {
  exchangeWeChatMiniProgramCode as exchangeWeChatCode,
  resolveWeChatMiniProgramConfig,
} from './wechat-miniprogram.js';
import { parsePagination } from './pagination.js';
import { parseConfig } from './runtime-config.js';
import type { Env } from '../types.js';
import { hasStorageBody, type ObjectStorage, type StorageListOptions, type StoragePutOptions } from './cloudflare/r2-types.js';
import { type WorkerKv } from './cloudflare/binding-types.js';
import { getObjectStorage } from './worker-storage.js';
import { getEmailSender, getInternalKv, getNamedKv, getPushSender, getVectorIndex, requireInternalKv } from './worker-bindings.js';
import { getPushLogs, redactPushToken, storePushLog, type PushLogEntry } from './push-token.js';
import type { PushPayload } from './cloudflare/push-types.js';
import { FCM_SEND_CONCURRENCY, mapSettledWithConcurrency } from './concurrency.js';
import type { VectorQueryOptions, VectorRecord } from './cloudflare/vector-types.js';
import {
  createManagedAdminUser,
  deleteManagedAdminUser,
  normalizeAdminUserUpdates,
  updateManagedAdminUser,
} from './admin-user-management.js';
import { hashPassword } from './password.js';
import { generateId } from './uuid.js';
import { TableRef, type FlatTableTransport } from '@flarebase/core';
import { buildInternalHandlerContext } from './internal-request.js';
import { handlePrimaryD1Table } from './d1-handler.js';
import { PRIMARY_BATCH_MAX_BODY_BYTES, primaryBatchBody, primaryFilterBatchBody } from './primary-batch-contract.js';
import { FlareBaseError, resolvePluginFunctions, type ErrorResponse } from '@flarebase/shared';
import { resolvePublicRequestOrigin } from './public-origin.js';
import { parseFlatLiveChannel, publishFlatLiveBroadcast } from './database-live-emitter.js';

// ─── Function Context Types ───

export type {
  AdminAuthContext,
  FunctionActorProxy,
  FunctionActorStub,
  FunctionKvProxy,
  FunctionSqlProxy,
  UpsertExternalIdentityInput,
};

export interface AuthContext {
  id: string;
  email?: string;
  isAnonymous?: boolean;
  custom?: Record<string, unknown>;
}

export interface FunctionEmailProxy {
  readonly supportsIdempotency: boolean;
  send(options: {
    to: string;
    subject: string;
    html?: string;
    text?: string;
    idempotencyKey?: string;
  }): Promise<{ success: boolean; messageId?: string }>;
}

/**
 * AdminFlareBase-shaped context object injected as context.admin.
 *
 * Table operations use the primary handler without an HTTP or provider fallback.
 */
export interface FunctionAdminContext {
  /** Trusted table access, restricted to the configured business catalog. */
  table<T = Record<string, unknown>>(name: string): InternalSearchRelatedTableRef<T>;
  /** Raw primary Cloudflare D1 binding for trusted server code. */
  readonly d1: D1Database;
  /** Lightweight parameterized SQL helper backed by the primary D1 binding. */
  readonly sql: FunctionSqlProxy;
  /** Admin user management. */
  auth: AdminAuthContext;
  /** Server-side broadcast to a database-live channel. */
  broadcast(channel: string, event: string, payload?: Record<string, unknown>): Promise<void>;
  /** Inter-function calls. Calls another registered function by name. */
  functions: {
    call(name: string, data?: unknown): Promise<unknown>;
  };
  /** Access a user-defined KV namespace. */
  kv(namespace: string): FunctionKvProxy;
  /** Access a user-defined Vectorize index. */
  vector(index: string): FunctionVectorizeProxy;
  /** Address a keyed stateful actor declared under config.actors. */
  actor(name: string): FunctionActorProxy;
  /** Push notification management. */
  push: FunctionPushProxy;
}

/** Push notification proxy — routes through Worker HTTP. */
export interface FunctionPushProxy {
  /** Send a push notification to a single user's devices. */
  send(
    userId: string,
    payload: Record<string, unknown>,
  ): Promise<{ sent: number; failed: number; removed: number }>;
  /** Send push notifications to multiple users (no limit — server chunks internally at 500). */
  sendMany(
    userIds: string[],
    payload: Record<string, unknown>,
  ): Promise<{ sent: number; failed: number; removed: number }>;
  /** Get registered device tokens for a user — token values NOT exposed. */
  getTokens(userId: string): Promise<
    Array<{
      deviceId: string;
      platform: string;
      updatedAt: string;
      deviceInfo?: Record<string, string>;
      metadata?: Record<string, unknown>;
    }>
  >;
  /** Get push send logs for a user (last 24h,). */
  getLogs(
    userId: string,
    limit?: number,
  ): Promise<
    Array<{
      sentAt: string;
      userId: string;
      platform: string;
      status: string;
      collapseId?: string;
      error?: string;
    }>
  >;
  /** Send push directly using an FCM token (bypasses stored device lookups). Service Key only. */
  sendToToken(
    token: string,
    payload: Record<string, unknown>,
    platform?: string,
  ): Promise<{ sent: number; failed: number; error?: string }>;
  /** Send to an FCM topic. Service Key only. */
  sendToTopic(
    topic: string,
    payload: Record<string, unknown>,
  ): Promise<{ success: boolean; error?: string }>;
  /** Broadcast to all devices via /topics/all. Service Key only. */
  broadcast(payload: Record<string, unknown>): Promise<{ success: boolean; error?: string }>;
}

/** Storage proxy for App Functions — wraps ObjectStorage with convenience methods. */
export interface FunctionStorageProxy {
  /** Return a proxy scoped to a named storage bucket. */
  bucket(bucket: string): FunctionStorageProxy;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | string,
    options?: { contentType?: string; customMetadata?: Record<string, string> },
  ): Promise<void>;
  get(key: string): Promise<{
    body: ReadableStream;
    contentType: string;
    size: number;
    etag: string;
    customMetadata: Record<string, string>;
  } | null>;
  delete(key: string): Promise<void>;
  getSignedUrl(key: string, options?: { expiresIn?: number }): Promise<string>;
  getSignedUploadUrl(
    key: string,
    options?: { expiresIn?: number; maxBytes?: number | null },
  ): Promise<{ url: string; expiresAt: string; maxBytes: number | null }>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: Array<{ key: string; size: number; contentType: string }>;
    cursor?: string;
    truncated: boolean;
  }>;
  head(key: string): Promise<{
    key: string;
    size: number;
    contentType: string;
    etag: string;
    customMetadata: Record<string, string>;
  } | null>;
  createMultipartUpload(
    key: string,
    options?: { contentType?: string; customMetadata?: Record<string, string> },
  ): Promise<{ uploadId: string; key: string }>;
  uploadMultipartPart(
    key: string,
    uploadId: string,
    partNumber: number,
    value: ReadableStream | ArrayBuffer | string,
  ): Promise<{ partNumber: number; etag: string }>;
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<{ key: string; size: number; etag: string; contentType: string }>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
}

/** Vectorize proxy for App Functions — routes through Worker HTTP. */
export interface FunctionVectorizeProxy {
  upsert(
    vectors: Array<{
      id: string;
      values: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>,
  ): Promise<{ ok: true; count?: number; mutationId?: string }>;
  insert(
    vectors: Array<{
      id: string;
      values: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>,
  ): Promise<{ ok: true; count?: number; mutationId?: string }>;
  search(
    vector: number[],
    options?: {
      topK?: number;
      filter?: Record<string, unknown>;
      namespace?: string;
      returnValues?: boolean;
      returnMetadata?: boolean | 'all' | 'indexed' | 'none';
    },
  ): Promise<
    Array<{
      id: string;
      score: number;
      values?: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>
  >;
  queryById(
    vectorId: string,
    options?: {
      topK?: number;
      filter?: Record<string, unknown>;
      namespace?: string;
      returnValues?: boolean;
      returnMetadata?: boolean | 'all' | 'indexed' | 'none';
    },
  ): Promise<
    Array<{
      id: string;
      score: number;
      values?: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>
  >;
  getByIds(
    ids: string[],
  ): Promise<
    Array<{ id: string; values?: number[]; metadata?: Record<string, unknown>; namespace?: string }>
  >;
  delete(ids: string[]): Promise<{ ok: true; count?: number; mutationId?: string }>;
  describe(): Promise<{
    vectorCount: number;
    dimensions: number;
    metric: string;
    id?: string;
    name?: string;
    processedUpToDatetime?: string;
    processedUpToMutation?: string;
  }>;
}

/** App Function execution context. Use admin.table() for project data. */
export interface FunctionContext {
  /** Keep background work alive after the function response is returned. */
  waitUntil(promise: Promise<unknown>): void;
  request: Request;
  auth: AuthContext | null;
  /** Validated Service Key metadata when request passed config.serviceKeys validation. */
  serviceKey?: { kid: string; tier: 'root' | 'scoped'; scopes: string[] } | null;
  /** Trusted operations through the configured project resources. */
  admin: FunctionAdminContext;
  /**
   * URL path parameters extracted from file-system routing.
   * For dynamic routes like `functions/users/[userId]/posts/[postId].ts`,
   * params will contain `{ userId: '...', postId: '...' }`.
   *
   * @example
   * // functions/users/[userId].ts → GET /api/functions/users/abc123
   * context.params.userId // 'abc123'
   */
  params: Record<string, string>;
  /** The committed business table and operation for DB triggers. */
  trigger?: {
    /** DB trigger: table name. */
    table?: string;
    /** DB trigger: event type. */
    event?: 'insert' | 'update' | 'delete';
  };
  data?: { before?: Record<string, unknown>; after?: Record<string, unknown> };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** Configured server-side email sender, when an FlareBase email provider is available. */
  email?: FunctionEmailProxy;
  /** Environment variables, secrets, and bindings available to the Worker. */
  env?: Record<string, unknown>;
  storage?: FunctionStorageProxy; // Available when R2 binding present
  analytics?: unknown;
  /** Plugin-specific config from flarebase.config.ts plugins section. */
  pluginConfig?: Record<string, unknown>;
}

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

// ─── Function Registry ───

/**
 * In-memory function registry.
 * Populated at Worker startup from bundled config.
 * Key: function name or function name + HTTP method, Value: FunctionDefinition.
 */
const functionRegistry = new Map<string, FunctionDefinition>();

const HTTP_REGISTRY_SEPARATOR = '::';
export const DEFAULT_HTTP_FUNCTION_BODY_LIMIT_BYTES = 1024 * 1024;
export const MAX_HTTP_FUNCTION_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

export function httpFunctionBodyLimit(definition: FunctionDefinition): number {
  return definition.maxRequestBodyBytes ?? DEFAULT_HTTP_FUNCTION_BODY_LIMIT_BYTES;
}

function buildRegistryKey(name: string, def: FunctionDefinition): string {
  if (def.trigger.type !== 'http') return name;
  const trigger = def.trigger as unknown as { method?: string };
  const method = (trigger.method || '*').toUpperCase();
  return `${name}${HTTP_REGISTRY_SEPARATOR}${method}`;
}

export function getRegistryName(key: string, def: FunctionDefinition): string {
  if (def.trigger.type !== 'http') return key;
  const separatorIndex = key.lastIndexOf(HTTP_REGISTRY_SEPARATOR);
  return separatorIndex === -1 ? key : key.slice(0, separatorIndex);
}

export function registerFunction(name: string, def: FunctionDefinition): void {
  if (!def || typeof def !== 'object' || !def.trigger) {
    const received =
      typeof def === 'function'
        ? 'a plain function'
        : `${typeof def} (${JSON.stringify(def)?.slice(0, 100)})`;
    throw new Error(
      `registerFunction('${name}'): expected a FunctionDefinition with a 'trigger' property, but received ${received}. ` +
        `Functions must use defineFunction() from '@flarebase/shared' and be exported as named HTTP method exports ` +
        `(e.g. export const GET = defineFunction(...)). See https://docs.flarebase.dev/functions for details.`,
    );
  }
  if (
    def.trigger.type === 'http'
    && def.maxRequestBodyBytes !== undefined
    && (
      !Number.isSafeInteger(def.maxRequestBodyBytes)
      || def.maxRequestBodyBytes < 0
      || def.maxRequestBodyBytes > MAX_HTTP_FUNCTION_BODY_LIMIT_BYTES
    )
  ) {
    throw new Error(
      `registerFunction('${name}'): maxRequestBodyBytes must be a safe integer from 0 to ${MAX_HTTP_FUNCTION_BODY_LIMIT_BYTES}.`,
    );
  }
  functionRegistry.set(buildRegistryKey(name, def), def);
}

const PLUGIN_STORAGE_HOOKS = new Set<StorageTrigger['event']>([
  'beforeUpload', 'afterUpload', 'beforeDownload', 'beforeDelete', 'afterDelete', 'onMetadataUpdate',
]);

const PLUGIN_AUTH_HOOKS = new Set<AuthTrigger['event']>([
  'beforeSignUp', 'afterSignUp', 'beforeSignIn', 'afterSignIn', 'onTokenRefresh',
  'beforePasswordReset', 'afterPasswordReset', 'beforeSignOut', 'afterSignOut',
  'onDeleteAccount', 'onEmailVerified',
]);

/** Register shared plugin functions without replacing existing app definitions. */
export function registerPluginFunctions(plugins?: readonly PluginInstance[]): void {
  if (!plugins?.length) return;
  const appNames = new Set<string>();
  for (const [key, definition] of functionRegistry) {
    appNames.add(getRegistryName(key, definition));
  }
  for (const [name, { definition }] of resolvePluginFunctions(plugins, appNames)) {
    registerFunction(name, definition);
  }
  for (const plugin of plugins) {
    for (const [event, handler] of Object.entries(plugin.hooks ?? {})) {
      if (typeof handler !== 'function') continue;
      let trigger: StorageTrigger | AuthTrigger;
      if (PLUGIN_STORAGE_HOOKS.has(event as StorageTrigger['event'])) {
        trigger = { type: 'storage', event: event as StorageTrigger['event'] };
      } else if (PLUGIN_AUTH_HOOKS.has(event as AuthTrigger['event'])) {
        trigger = { type: 'auth', event: event as AuthTrigger['event'] };
      } else {
        console.warn(`[FlareBase] Ignoring unknown plugin hook event '${event}' in plugin '${plugin.name}'.`);
        continue;
      }
      registerFunction(`__hook__/${plugin.name}/${event}`, { trigger, handler });
    }
  }
}

export function getFunctionPluginName(
  config: FlareBaseConfig,
  name: string,
  definition: FunctionDefinition,
): string | undefined {
  return config.plugins?.find(({ functions }) =>
    functions && Object.hasOwn(functions, name) && functions[name] === definition
  )?.name;
}

export function getRegisteredFunctions(): Map<string, FunctionDefinition> {
  return functionRegistry;
}

/** Clear all registered functions — used for test isolation. */
export function clearFunctionRegistry(): void {
  functionRegistry.clear();
}

export function getFunctionsByTrigger(
  type: FunctionTrigger['type'],
  match?: Partial<DbTrigger | AuthTrigger | StorageTrigger | ScheduleTrigger | HttpTrigger>,
): Array<{ name: string; definition: FunctionDefinition }> {
  const results: Array<{ name: string; definition: FunctionDefinition }> = [];
  for (const [key, def] of functionRegistry) {
    if (def.trigger.type !== type) continue;
    const name = getRegistryName(key, def);
    if (match) {
      let matched = true;
      for (const [key, value] of Object.entries(match)) {
        if (key === 'type') continue;
        if ((def.trigger as unknown as Record<string, unknown>)[key] !== value) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
    }
    results.push({ name, definition: def });
  }
  return results;
}

// ─── Route Pattern Matching (File-System Routing) ───

interface CompiledRoute {
  name: string;
  /** Matched HTTP path relative to /api/functions (trigger.path or route name). */
  path: string;
  definition: FunctionDefinition;
  /** HTTP method constraint — null means any method */
  method: string | null;
  /** Regex pattern for matching URL paths */
  pattern: RegExp;
  /** Ordered param names extracted from pattern */
  paramNames: string[];
  /** Whether this route has dynamic segments */
  isDynamic: boolean;
  /** Specificity score for ordering (higher = more specific) */
  specificity: number;
}

const compiledRoutes: CompiledRoute[] = [];

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeHttpRoutePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  return trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Compile a route name (e.g., 'users/[userId]/posts/[postId]') into a regex pattern.
 */
function compileRoutePattern(name: string): {
  pattern: RegExp;
  paramNames: string[];
  isDynamic: boolean;
} {
  const paramNames: string[] = [];
  let isDynamic = false;

  if (name === '' || name === '/') {
    return { pattern: /^$/, paramNames: [], isDynamic: false };
  }

  const segments = name.split('/');
  const regexParts: string[] = [];

  for (const segment of segments) {
    // Catch-all: [...slug]
    const catchAllMatch = segment.match(/^\[\.\.\.([^\]]+)\]$/);
    if (catchAllMatch) {
      paramNames.push(catchAllMatch[1]);
      regexParts.push('(.+)');
      isDynamic = true;
      continue;
    }

    // Dynamic param: [userId]
    const paramMatch = segment.match(/^\[([^\]]+)\]$/);
    if (paramMatch) {
      paramNames.push(paramMatch[1]);
      regexParts.push('([^/]+)');
      isDynamic = true;
      continue;
    }

    // Express-style dynamic param in custom trigger.path: :userId
    const colonParamMatch = segment.match(/^:([^/]+)$/);
    if (colonParamMatch) {
      paramNames.push(colonParamMatch[1]);
      regexParts.push('([^/]+)');
      isDynamic = true;
      continue;
    }

    // Static segment
    regexParts.push(escapeRegex(segment));
  }

  const pattern = new RegExp(`^${regexParts.join('/')}$`);
  return { pattern, paramNames, isDynamic };
}

/**
 * Calculate route specificity for ordering.
 * Static segments score higher than dynamic ones. More segments = higher score.
 */
function calculateSpecificity(name: string): number {
  if (name === '' || name === '/') return 0;
  const segments = name.split('/');
  let score = segments.length * 100;
  for (const seg of segments) {
    if (seg.match(/^\[\.\.\.([^\]]+)\]$/)) {
      score -= 50; // Catch-all is least specific
    } else if (seg.match(/^\[([^\]]+)\]$/) || seg.startsWith(':')) {
      score -= 10; // Dynamic param
    } else {
      score += 10; // Static segment bonus
    }
  }
  return score;
}

/**
 * Rebuild compiled routes from the function registry.
 * Must be called after all functions are registered (after initFunctionRegistry()).
 */
export function rebuildCompiledRoutes(): void {
  compiledRoutes.length = 0;
  const seenRoutes = new Map<string, string>();

  for (const [key, def] of functionRegistry) {
    if (def.trigger.type !== 'http') continue;
    const name = getRegistryName(key, def);

    const trigger = def.trigger as unknown as { type: string; method?: string; path?: string };
    const routePath = normalizeHttpRoutePath(trigger.path ?? name);
    const { pattern, paramNames, isDynamic } = compileRoutePattern(routePath);
    const routeKey = `${(trigger.method || '*').toUpperCase()}:${pattern.source}`;
    const previous = seenRoutes.get(routeKey);
    if (previous) {
      throw new Error(
        `HTTP route collision: '${name}' and '${previous}' both resolve to ` +
          `'/${routePath || ''}' for method ${(trigger.method || '*').toUpperCase()}.`,
      );
    }
    seenRoutes.set(routeKey, name);

    compiledRoutes.push({
      name,
      path: routePath,
      definition: def,
      method: trigger.method || null,
      pattern,
      paramNames,
      isDynamic,
      specificity: calculateSpecificity(routePath),
    });
  }

  // Sort by specificity (most specific first)
  compiledRoutes.sort((a, b) => b.specificity - a.specificity);
}

/**
 * Match a request path against compiled routes.
 * Returns the matched route and extracted params, or null if no match.
 */
export function matchRoute(
  path: string,
  method: string,
  options?: { decodeParams?: boolean },
): { route: CompiledRoute; params: Record<string, string> } | null {
  for (const route of compiledRoutes) {
    // Method check (skip if method doesn't match)
    if (route.method && route.method.toUpperCase() !== method.toUpperCase()) continue;

    const match = route.pattern.exec(path);
    if (!match) continue;

    // Extract params
    const params: Record<string, string> = {};
    for (let i = 0; i < route.paramNames.length; i++) {
      const rawValue = match[i + 1];
      if (options?.decodeParams === false) {
        params[route.paramNames[i]] = rawValue;
      } else {
        try {
          params[route.paramNames[i]] = decodeURIComponent(rawValue);
        } catch {
          params[route.paramNames[i]] = rawValue;
        }
      }
    }

    return { route, params };
  }

  return null;
}

/**
 * Whether the matched App Function owns Bearer-token validation for this
 * request. Only the canonical /api/functions route can opt into this behavior;
 * malformed paths and unmatched methods remain under FlareBase auth handling.
 */
export function usesCustomBearerAuth(pathname: string, method: string): boolean {
  const prefix = '/api/functions/';
  if (!pathname.startsWith(prefix)) return false;

  const encodedFunctionPath = pathname.slice(prefix.length);
  if (!encodedFunctionPath) return false;

  let functionPath: string;
  try {
    // Hono decodes the catch-all route parameter before functionsRoute calls
    // matchRoute. Mirror that behavior here so encoded separators cannot make
    // auth inspect one definition while dispatch executes another.
    functionPath = decodeURIComponent(encodedFunctionPath);
  } catch {
    return false;
  }

  return matchRoute(functionPath, method, { decodeParams: false })?.route.definition.customBearerAuth === true;
}

/**
 * Check if a route exists for a given path (any method).
 * Used for 405 detection.
 */
export function routeExistsForPath(path: string): boolean {
  for (const route of compiledRoutes) {
    if (route.pattern.test(path)) return true;
  }
  return false;
}

// ─── Middleware Registry ───

const middlewareRegistry = new Map<string, (context: unknown) => Promise<unknown>>();

/**
 * Register a directory middleware handler.
 * @param dirPath Directory path relative to functions/ (empty string = root)
 * @param handler Middleware handler (default export)
 */
export function registerMiddleware(
  dirPath: string,
  handler: { default?: (ctx: unknown) => Promise<unknown> } | ((ctx: unknown) => Promise<unknown>),
): void {
  const fn =
    typeof handler === 'function'
      ? handler
      : ((handler.default ?? handler) as (ctx: unknown) => Promise<unknown>);
  middlewareRegistry.set(dirPath, fn);
}

/** Clear middleware registry — used for test isolation. */
export function clearMiddlewareRegistry(): void {
  middlewareRegistry.clear();
}

/**
 * Get middleware chain for a given function path.
 * Returns middlewares ordered from root to most specific directory.
 *
 * Example: for function 'admin/users/[userId]':
 *   1. middleware at '' (root)
 *   2. middleware at 'admin'
 *   3. middleware at 'admin/users'
 */
export function getMiddlewareChain(
  functionName: string,
): Array<(context: unknown) => Promise<unknown>> {
  const chain: Array<(context: unknown) => Promise<unknown>> = [];

  // Check root middleware
  const rootMw = middlewareRegistry.get('');
  if (rootMw) chain.push(rootMw);

  // Check each directory level
  if (functionName) {
    const parts = functionName.split('/');
    let dirPath = '';
    // Iterate directory parts (all segments except the last, which is the file)
    for (let i = 0; i < parts.length - 1; i++) {
      dirPath = dirPath ? `${dirPath}/${parts[i]}` : parts[i];
      const mw = middlewareRegistry.get(dirPath);
      if (mw) chain.push(mw);
    }
  }

  return chain;
}

/**
 * Wrap a method-export handler (from named export like GET, POST) into a FunctionDefinition.
 * Called by generated registry code.
 */
export function wrapMethodExport(
  handler:
    | FunctionDefinition
    | {
        handler?: (ctx: unknown) => Promise<unknown>;
        auth?: FunctionDefinition['auth'];
        rateLimit?: FunctionDefinition['rateLimit'];
        captcha?: boolean;
        customBearerAuth?: boolean;
        maxRequestBodyBytes?: number;
        trigger?: { path?: string };
      }
    | ((ctx: unknown) => Promise<unknown>),
  method: string,
  runtimeTrigger?: { path?: string },
): FunctionDefinition {
  if (
    method === '*' &&
    handler &&
    typeof handler === 'object' &&
    'handler' in handler &&
    'trigger' in handler &&
    handler.trigger &&
    typeof handler.trigger === 'object' &&
    'type' in handler.trigger
  ) {
    return handler as FunctionDefinition;
  }

  // handler can be: raw function, or { handler, auth?, rateLimit?, captcha? } from defineFunction()
  let fn: (ctx: unknown) => Promise<unknown>;
  let auth: FunctionDefinition['auth'] | undefined;
  let rateLimit: FunctionDefinition['rateLimit'] | undefined;
  let captcha: boolean | undefined;
  let customBearerAuth: boolean | undefined;
  let maxRequestBodyBytes: number | undefined;
  let path: string | undefined;

  if (typeof handler === 'function') {
    fn = handler;
  } else if (handler && typeof handler === 'object') {
    fn = (handler.handler ?? handler) as unknown as (ctx: unknown) => Promise<unknown>;
    auth = handler.auth;
    rateLimit = handler.rateLimit;
    captcha = handler.captcha;
    customBearerAuth = handler.customBearerAuth;
    maxRequestBodyBytes = handler.maxRequestBodyBytes;
    if (
      'trigger' in handler &&
      handler.trigger &&
      typeof handler.trigger === 'object' &&
      'path' in handler.trigger
    ) {
      const triggerPath = handler.trigger.path;
      path = typeof triggerPath === 'string' ? triggerPath : undefined;
    }
  } else {
    fn = handler as (ctx: unknown) => Promise<unknown>;
  }

  return {
    trigger: {
      type: 'http',
      ...(method === '*' ? {} : { method: method as HttpTrigger['method'] }),
      ...(runtimeTrigger?.path ? { path: runtimeTrigger.path } : path ? { path } : {}),
    },
    ...(auth !== undefined ? { auth } : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
    captcha,
    customBearerAuth,
    maxRequestBodyBytes,
    handler: fn,
  };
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

// ─── AdminAuth Context Builder ───

interface AdminAuthOptions {
  resolveAuthRecords?: () => AuthDb | undefined;
  serviceKey?: string;
  /** Worker origin URL — enables createUser via HTTP relay. */
  workerUrl?: string;
  /** KV namespace — used for public profile caches. */
  internalKv?: WorkerKv;
  /** Worker env — enables session issuance via createSession(). */
  env?: Env;
  /** Optional Worker background execution context for async cache sync. */
  executionCtx?: WorkerBackground;
}

/**
 * Build admin auth context for App Functions.
 * Local auth uses the records port. List/create may relay over the Worker
 * when a URL and Service Key are explicitly available.
 */
export function buildAdminAuthContext(options: AdminAuthOptions): AdminAuthContext {
  const { resolveAuthRecords, serviceKey, workerUrl, internalKv, env, executionCtx } = options;

  /** Ensure DB is available, or throw a clear error. */
  const requireAuthDb = (op: string): AuthDb => {
    const authRecords = resolveAuthRecords?.();
    if (!authRecords) {
      throw new Error(
        `admin.auth.${op}() requires DB D1. ` +
          'Not available in this context — use the Admin API or SDK.',
      );
    }
    return authRecords;
  };

  return {
    async getUser(userId: string): Promise<Record<string, unknown>> {
      const db = requireAuthDb('getUser');
      const user = await db.getUserById(userId);
      if (!user) throw new Error(`User not found: ${userId}`);
      return authView.sanitizeUser(user, { includeAppMetadata: true });
    },

    async listUsers(opts?: {
      limit?: number;
      cursor?: string;
    }): Promise<{ users: Record<string, unknown>[]; cursor?: string }> {
      const authRecords = resolveAuthRecords?.();
      if (authRecords) {
        // First-boot safety: like createUser below, a fresh deployment may
        // call admin.auth.listUsers() before any auth route has initialized
        // the schema (e.g. a bootstrap function probing for existing users).
        await authRecords.ensureAuthSchema();
        const { limit, offset } = parsePagination(opts?.limit?.toString(), opts?.cursor);
        const result = await authRecords.listUsers(limit, offset);
        const nextOffset = offset + limit;
        return {
          users: result.users.map((u) => authView.sanitizeUser(u, { includeAppMetadata: true })),
          cursor: nextOffset < result.total ? String(nextOffset) : undefined,
        };
      }
      if (workerUrl && serviceKey) {
        // HTTP relay fallback: GET /api/auth/admin/users → Worker → D1
        const params = new URLSearchParams();
        if (opts?.limit) params.set('limit', String(opts.limit));
        if (opts?.cursor) params.set('cursor', opts.cursor);
        const qs = params.toString();
        const res = await fetch(`${workerUrl}/api/auth/admin/users${qs ? `?${qs}` : ''}`, {
          method: 'GET',
          headers: { 'X-FlareBase-Service-Key': serviceKey },
        });
        if (!res.ok) throw new Error(`admin.auth.listUsers() relay failed: ${res.status}`);
        return res.json() as Promise<{ users: Record<string, unknown>[]; cursor?: string }>;
      }
      throw new Error(
        'admin.auth.listUsers() is not available in this context (requires D1 or workerUrl). ' +
          'Pass workerUrl to buildFunctionContext(), or use the external SDK.',
      );
    },

    async createUser(data: {
      email: string;
      password: string;
      displayName?: string;
      role?: string;
    }): Promise<Record<string, unknown>> {
      // Trusted local auth does not need an HTTP credential.
      const authRecords = resolveAuthRecords?.();
      if (authRecords) {
        // Input validation (mirrors routes/admin-auth.ts guards)
        if (!data.email || typeof data.email !== 'string')
          throw new Error('Email and password are required.');
        if (!data.password || typeof data.password !== 'string')
          throw new Error('Email and password are required.');
        const email = data.email.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new Error('Invalid email format.');
        }
        if (data.password.length < 8) throw new Error('Password must be at least 8 characters.');
        if (data.password.length > 256) throw new Error('Password must not exceed 256 characters.');
        if (data.displayName && data.displayName.length > 200) {
          throw new Error('Display name must not exceed 200 characters.');
        }
        // Role validation (mirrors normalizeOptionalRole in routes/admin-auth.ts)
        let role = 'user';
        if (data.role !== undefined) {
          if (typeof data.role !== 'string') throw new Error('Role must be a non-empty string.');
          const trimmed = data.role.trim();
          if (!trimmed) throw new Error('Role must be a non-empty string.');
          if (trimmed.length > 100) throw new Error('Role must not exceed 100 characters.');
          role = trimmed;
        }

        // Ensure auth tables exist (critical for fresh databases)
        await authRecords.ensureAuthSchema();
        const user = await createManagedAdminUser(
          authRecords,
          {
            userId: generateId(),
            email,
            passwordHash: await hashPassword(data.password),
            displayName: data.displayName,
            role,
            verified: true,
          },
          { kv: internalKv },
        );
        return authView.sanitizeUser(user, { includeAppMetadata: true });
      }
      if (workerUrl && serviceKey) {
        // HTTP relay fallback: POST /api/auth/admin/users → Worker → D1
        const res = await fetch(`${workerUrl}/api/auth/admin/users`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-FlareBase-Service-Key': serviceKey,
          },
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({ message: 'createUser failed' }))) as {
            message: string;
          };
          throw new Error(err.message);
        }
        const result = (await res.json()) as { user: Record<string, unknown> };
        return result.user;
      }
      throw new Error(
        'admin.auth.createUser() is not available in this context (requires D1 or workerUrl). ' +
          'Pass workerUrl to buildFunctionContext(), or use the external SDK.',
      );
    },

    async updateUser(
      userId: string,
      data: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const db = requireAuthDb('updateUser');
      const updates = await normalizeAdminUserUpdates(data);
      const user = await updateManagedAdminUser(db, userId, updates as Record<string, unknown>, {
        kv: internalKv,
      });
      if (!user) throw new Error(`admin.auth.updateUser failed: user not found`);
      return authView.sanitizeUser(user, { includeAppMetadata: true });
    },

    async deleteUser(userId: string): Promise<void> {
      const db = requireAuthDb('deleteUser');
      const deleted = await deleteManagedAdminUser(db, userId, {
        kv: internalKv,
      });
      if (!deleted) {
        throw new Error(`admin.auth.deleteUser failed: user not found`);
      }
    },

    async setCustomClaims(userId: string, claims: Record<string, unknown>): Promise<void> {
      const db = requireAuthDb('setCustomClaims');
      await db.updateUser(userId, {
        customClaims: JSON.stringify(claims),
      });
    },

    async revokeAllSessions(userId: string): Promise<void> {
      const db = requireAuthDb('revokeAllSessions');
      await db.deleteAllUserSessions(userId);
    },

    async getUserByExternalIdentity(
      provider: string,
      providerUserId: string,
    ): Promise<Record<string, unknown> | null> {
      const db = requireAuthDb('getUserByExternalIdentity');
      return lookupUserByExternalIdentity(db, provider, providerUserId);
    },

    async upsertExternalIdentity(input: UpsertExternalIdentityInput): Promise<{
      user: Record<string, unknown>;
      created: boolean;
    }> {
      const db = requireAuthDb('upsertExternalIdentity');
      return upsertUserExternalIdentity(db, input, { kv: internalKv, executionCtx });
    },

    async createSession(
      userId: string,
      sessionOptions?: {
        ip?: string;
        userAgent?: string;
        customClaims?: Record<string, unknown>;
      },
    ): Promise<{
      user: Record<string, unknown>;
      accessToken: string;
      refreshToken: string;
      sessionId: string;
    }> {
      const db = requireAuthDb('createSession');
      if (!env) {
        throw new FlareBaseError(
          500,
          'admin.auth.createSession() requires the Worker env with DB and JWT_USER_SECRET.',
          undefined,
          'internal-error',
        );
      }
      await db.ensureAuthSchema();
      const user = await db.getUserById(userId);
      if (!user) {
        throw new FlareBaseError(404, `User not found: ${userId}`, undefined, 'user-not-found');
      }
      if (Number(user.disabled) === 1) {
        throw new FlareBaseError(403, 'This account has been disabled.', undefined, 'account-disabled');
      }
      const tokens = await createSessionAndTokens(
        env,
        userId,
        sessionOptions?.ip ?? '',
        sessionOptions?.userAgent ?? '',
        { customClaims: sessionOptions?.customClaims },
      );
      const freshUser = (await db.getUserById(userId)) ?? user;
      return {
        user: authView.sanitizeUser(freshUser, { includeAppMetadata: true }),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        sessionId: tokens.sessionId,
      };
    },

    async exchangeWeChatMiniProgramCode(code: string): Promise<{
      openid: string;
      unionid?: string;
    }> {
      const creds = resolveWeChatMiniProgramConfig(env);
      if (!creds) {
        throw new FlareBaseError(
          400,
          'WeChat Mini Program is not configured in Auth Settings.',
          undefined,
          'provider-not-configured',
        );
      }
      return exchangeWeChatCode(code, creds);
    },
  };
}

// ─── Full Function Context Builder ───

export interface BuildFunctionContextOptions {
  request: Request;
  auth: AuthContext | null;
  authRecords?: AuthDb;
  config: FlareBaseConfig;
  serviceKey?: string;
  /** Validated Service Key metadata for the incoming HTTP request, if any. */
  serviceKeyInfo?: { kid: string; tier: 'root' | 'scoped'; scopes: string[] } | null;
  storage?: unknown;
  analytics?: unknown;
  data?: { before?: Record<string, unknown>; after?: Record<string, unknown> };
  /** KV namespace — used for public profile caches. */
  internalKv?: WorkerKv;
  env?: Env;
  executionCtx?: WorkerBackground;
  /**
   * Worker origin URL for context.admin internal HTTP transport.
   */
  workerUrl?: string;
  /** Browser-facing origin used only for URLs returned to application clients. */
  publicUrl?: string;
  /** Current call depth for inter-function calls. */
  callDepth?: number;
  /** Active actor call chain for serial re-entrancy deadlock detection. */
  actorCallChain?: readonly string[];
  dbTriggerDepth?: number;
  /** Plugin name — when set, injects pluginConfig from config.plugins[pluginName]. */
  pluginName?: string;
  /** Committed business table and operation for DB triggers. */
  triggerInfo?: {
    table: string;
    event: 'insert' | 'update' | 'delete';
  };
  /** URL path parameters extracted from file-system routing (e.g., { userId: '...' }). */
  params?: Record<string, string>;
}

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

export interface DbTriggerBatchItem {
  table: string;
  event: 'insert' | 'update' | 'delete';
  data: { before?: Record<string, unknown>; after?: Record<string, unknown> };
}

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
  for (const [key, definition] of functionRegistry) {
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

// ─── KV / Vectorize Proxy Builders ───

function normalizeWorkerUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function readInternalWorkerUrl(
  env?: Pick<Env, 'FLAREBASE_INTERNAL_WORKER_URL'> | Record<string, unknown> | null,
): string | undefined {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return undefined;
  }

  const candidate = (env as Record<string, unknown>).FLAREBASE_INTERNAL_WORKER_URL;
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return undefined;
  }

  return normalizeWorkerUrl(candidate);
}

/** Extract base URL (protocol + host) from a request URL. Used for self-fetch in hook/migration contexts. */
export function getWorkerUrl(
  requestUrl: string,
  env?: Pick<Env, 'FLAREBASE_INTERNAL_WORKER_URL'> | Record<string, unknown> | null,
): string | undefined {
  const internalWorkerUrl = readInternalWorkerUrl(env);
  if (internalWorkerUrl) {
    return internalWorkerUrl;
  }

  try {
    const u = new URL(requestUrl);
    return normalizeWorkerUrl(`${u.protocol}//${u.host}`);
  } catch {
    return undefined;
  }
}

export function requireWorkerUrl(
  method: string,
  workerUrl?: string,
  serviceKey?: string,
): { url: string; key: string } {
  if (!workerUrl || !serviceKey) {
    throw new Error(
      `admin.${method}() requires workerUrl and serviceKey. Pass them to buildFunctionContext().`,
    );
  }
  return { url: workerUrl, key: serviceKey };
}

export function buildFunctionKvProxy(
  namespace: string,
  config?: FlareBaseConfig,
  env?: Env,
  workerUrl?: string,
  serviceKey?: string,
): FunctionKvProxy {
  const directBinding = getNamedKv(config, env, namespace);

  return {
    async get(key: string): Promise<string | null> {
      if (directBinding) {
        return directBinding.get(key);
      }
      const { url, key: sk } = requireWorkerUrl('kv().get', workerUrl, serviceKey);
      const res = await fetch(`${url}/api/kv/${namespace}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': sk },
        body: JSON.stringify({ action: 'get', key }),
      });
      if (!res.ok) throw new Error(`kv().get() failed: ${res.status}`);
      const data = (await res.json()) as { value: string | null };
      return data.value;
    },
    async set(key: string, value: string, options?: { ttl?: number }): Promise<void> {
      if (directBinding) {
        await directBinding.put(key, value, options?.ttl ? { ttlSeconds: options.ttl } : undefined);
        return;
      }
      const { url, key: sk } = requireWorkerUrl('kv().set', workerUrl, serviceKey);
      const res = await fetch(`${url}/api/kv/${namespace}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': sk },
        body: JSON.stringify({ action: 'set', key, value, ttl: options?.ttl }),
      });
      if (!res.ok) throw new Error(`kv().set() failed: ${res.status}`);
    },
    async delete(key: string): Promise<void> {
      if (directBinding) {
        await directBinding.delete(key);
        return;
      }
      const { url, key: sk } = requireWorkerUrl('kv().delete', workerUrl, serviceKey);
      const res = await fetch(`${url}/api/kv/${namespace}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': sk },
        body: JSON.stringify({ action: 'delete', key }),
      });
      if (!res.ok) throw new Error(`kv().delete() failed: ${res.status}`);
    },
    async list(options?: {
      prefix?: string;
      limit?: number;
      cursor?: string;
    }): Promise<{ keys: string[]; cursor?: string }> {
      if (directBinding) {
        return directBinding.list(options ?? {});
      }
      const { url, key: sk } = requireWorkerUrl('kv().list', workerUrl, serviceKey);
      const res = await fetch(`${url}/api/kv/${namespace}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': sk },
        body: JSON.stringify({ action: 'list', ...options }),
      });
      if (!res.ok) throw new Error(`kv().list() failed: ${res.status}`);
      return res.json() as Promise<{ keys: string[]; cursor?: string }>;
    },
  };
}

export function buildFunctionVectorizeProxy(
  index: string,
  config?: FlareBaseConfig,
  env?: Env,
  workerUrl?: string,
  serviceKey?: string,
): FunctionVectorizeProxy {
  const indexConfig = config?.vectorize?.[index];
  const port = env && indexConfig ? getVectorIndex(env, index, indexConfig) : undefined;
  type Request =
    | { action: 'upsert' | 'insert'; vectors: VectorRecord[] }
    | ({ action: 'search'; vector: number[] } & VectorQueryOptions)
    | ({ action: 'queryById'; vectorId: string } & VectorQueryOptions)
    | { action: 'getByIds' | 'delete'; ids: string[] }
    | { action: 'describe' };
  const post = async (body: Request, label: string) => {
    if (port) {
      switch (body.action) {
        case 'upsert':
        case 'insert':
          return { ok: true, ...await port[body.action](body.vectors) };
        case 'search': {
          const { action: _action, vector, ...options } = body;
          return port.query(vector, options);
        }
        case 'queryById': {
          if (!port.queryById) throw new Error('queryById is not available on this Vectorize binding');
          const { action: _action, vectorId, ...options } = body;
          return port.queryById(vectorId, options);
        }
        case 'getByIds':
          return { vectors: await port.getByIds(body.ids) };
        case 'delete':
          return { ok: true, ...await port.deleteByIds(body.ids) };
        case 'describe':
          return port.describe();
      }
    }
    const { url, key: sk } = requireWorkerUrl(label, workerUrl, serviceKey);
    const res = await fetch(`${url}/api/vectorize/${index}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': sk },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${label} failed: ${res.status}`);
    return res.json() as Promise<Record<string, unknown>>;
  };

  return {
    async upsert(vectors) {
      const data = await post({ action: 'upsert', vectors }, 'vector().upsert');
      return data as unknown as { ok: true; count?: number; mutationId?: string };
    },
    async insert(vectors) {
      const data = await post({ action: 'insert', vectors }, 'vector().insert');
      return data as unknown as { ok: true; count?: number; mutationId?: string };
    },
    async search(vector, options) {
      const data = await post(
        {
          action: 'search',
          vector,
          topK: options?.topK,
          filter: options?.filter,
          namespace: options?.namespace,
          returnValues: options?.returnValues,
          returnMetadata: options?.returnMetadata,
        },
        'vector().search',
      );
      return (
        data as {
          matches: Array<{
            id: string;
            score: number;
            values?: number[];
            metadata?: Record<string, unknown>;
            namespace?: string;
          }>;
        }
      ).matches;
    },
    async queryById(vectorId, options) {
      const data = await post(
        {
          action: 'queryById',
          vectorId,
          topK: options?.topK,
          filter: options?.filter,
          namespace: options?.namespace,
          returnValues: options?.returnValues,
          returnMetadata: options?.returnMetadata,
        },
        'vector().queryById',
      );
      return (
        data as {
          matches: Array<{
            id: string;
            score: number;
            values?: number[];
            metadata?: Record<string, unknown>;
            namespace?: string;
          }>;
        }
      ).matches;
    },
    async getByIds(ids) {
      const data = await post({ action: 'getByIds', ids }, 'vector().getByIds');
      return (
        data as {
          vectors: Array<{
            id: string;
            values?: number[];
            metadata?: Record<string, unknown>;
            namespace?: string;
          }>;
        }
      ).vectors;
    },
    async delete(ids) {
      const data = await post({ action: 'delete', ids }, 'vector().delete');
      return data as unknown as { ok: true; count?: number; mutationId?: string };
    },
    async describe() {
      const data = await post({ action: 'describe' }, 'vector().describe');
      return data as unknown as { vectorCount: number; dimensions: number; metric: string };
    },
  };
}

// ─── Storage Proxy Builder ───

export function buildFunctionStorageProxy(
  storage: ObjectStorage,
  bucket: string,
  env: Env,
  workerUrl?: string,
): FunctionStorageProxy {
  const prefix = (key: string) => `${bucket}/${key}`;

  return {
    bucket(name) {
      return buildFunctionStorageProxy(storage, name, env, workerUrl);
    },

    async put(key, value, options) {
      const httpMeta: StoragePutOptions = {};
      if (options?.contentType) httpMeta.httpMetadata = { contentType: options.contentType };
      if (options?.customMetadata) httpMeta.customMetadata = options.customMetadata;
      await storage.put(prefix(key), value, httpMeta);
    },

    async get(key) {
      const obj = await storage.get(prefix(key));
      if (!obj || !hasStorageBody(obj)) return null;
      return {
        body: obj.body,
        contentType: (obj.httpMetadata?.contentType as string) ?? 'application/octet-stream',
        size: obj.size,
        etag: obj.etag,
        customMetadata: (obj.customMetadata as Record<string, string>) ?? {},
      };
    },

    async delete(key) {
      await storage.delete(prefix(key));
    },

    async getSignedUrl(key, options) {
      const secret = (env as unknown as Record<string, string>).JWT_USER_SECRET;
      if (!secret) throw new Error('Signed URLs require JWT_USER_SECRET to be configured.');
      const expiresIn = options?.expiresIn ?? 3600;
      const expiresAt = Date.now() + expiresIn * 1000;
      const obj = await storage.head(prefix(key));
      if (!obj) {
        throw new Error(`Cannot create a signed download URL for missing object '${key}'.`);
      }
      const { createSignedToken } = await import('../routes/storage.js');
      const token = await createSignedToken(key, bucket, expiresAt, secret, {
        file: {
          size: obj.size,
          contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
          etag: obj.etag,
          uploadedAt: obj.uploadedAt?.toISOString(),
        },
      });
      const base = workerUrl ?? 'http://localhost:8787';
      const signedUrl = new URL(
        `/api/storage/${encodeURIComponent(bucket)}/${encodeURIComponent(key)}`,
        base,
      );
      signedUrl.searchParams.set('token', token);
      return signedUrl.href;
    },

    async getSignedUploadUrl(key, options) {
      const secret = (env as unknown as Record<string, string>).JWT_USER_SECRET;
      if (!secret) throw new Error('Signed upload URLs require JWT_USER_SECRET to be configured.');
      const expiresIn = options?.expiresIn ?? 1800;
      const expiresAt = Date.now() + expiresIn * 1000;
      const maxBytes = typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes)
        ? Math.max(0, Math.trunc(options.maxBytes))
        : null;
      const { createSignedUploadToken } = await import('../routes/storage.js');
      const token = await createSignedUploadToken(key, bucket, expiresAt, secret, maxBytes);
      const base = workerUrl ?? 'http://localhost:8787';
      const signedUrl = new URL(`/api/storage/${encodeURIComponent(bucket)}/upload`, base);
      signedUrl.searchParams.set('token', token);
      signedUrl.searchParams.set('key', key);
      return {
        url: signedUrl.href,
        expiresAt: new Date(expiresAt).toISOString(),
        maxBytes,
      };
    },

    async list(options) {
      const listOptions: StorageListOptions = {};
      if (options?.prefix) listOptions.prefix = prefix(options.prefix);
      else listOptions.prefix = `${bucket}/`;
      if (options?.limit) listOptions.limit = options.limit;
      if (options?.cursor) listOptions.cursor = options.cursor;
      const result = await storage.list(listOptions);
      const prefixLen = `${bucket}/`.length;
      return {
        keys: result.objects.map((obj) => ({
          key: obj.key.slice(prefixLen),
          size: obj.size,
          contentType: (obj.httpMetadata?.contentType as string) ?? 'application/octet-stream',
        })),
        cursor: result.truncated ? result.cursor : undefined,
        truncated: result.truncated,
      };
    },

    async head(key) {
      const obj = await storage.head(prefix(key));
      if (!obj) return null;
      return {
        key,
        size: obj.size,
        contentType: (obj.httpMetadata?.contentType as string) ?? 'application/octet-stream',
        etag: obj.etag,
        customMetadata: (obj.customMetadata as Record<string, string>) ?? {},
      };
    },

    async createMultipartUpload(key, options) {
      const upload = await storage.createMultipartUpload(prefix(key), {
        httpMetadata: options?.contentType ? { contentType: options.contentType } : undefined,
        customMetadata: options?.customMetadata,
      });
      return { uploadId: upload.uploadId, key };
    },

    async uploadMultipartPart(key, uploadId, partNumber, value) {
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
        throw new Error('Multipart partNumber must be an integer between 1 and 10000.');
      }
      const upload = storage.resumeMultipartUpload(prefix(key), uploadId);
      const part = await upload.uploadPart(partNumber, value);
      return { partNumber: part.partNumber, etag: part.etag };
    },

    async completeMultipartUpload(key, uploadId, parts) {
      const upload = storage.resumeMultipartUpload(prefix(key), uploadId);
      const completed = await upload.complete(parts);
      return {
        key,
        size: completed.size,
        etag: completed.etag,
        contentType: (completed.httpMetadata?.contentType as string) ?? 'application/octet-stream',
      };
    },

    async abortMultipartUpload(key, uploadId) {
      await storage.resumeMultipartUpload(prefix(key), uploadId).abort();
    },
  };
}

// ─── Push Proxy Builder ───

export function buildFunctionPushProxy(
  workerUrl?: string,
  serviceKey?: string,
  env?: Env,
  executionCtx?: WorkerBackground,
): FunctionPushProxy {
  const runWaitUntil = (promise: Promise<unknown>): void => {
    if (executionCtx) {
      try {
        executionCtx.waitUntil(promise);
        return;
      } catch {
        // Ignore background scheduling failures outside active request lifetime
      }
    }
    void promise.catch((err) => {
      console.error('[Push] background task failed:', err);
    });
  };

  const normalizePushPayload = (rawPayload: Record<string, unknown>): PushPayload => {
    const notification = rawPayload.notification && typeof rawPayload.notification === 'object'
      ? rawPayload.notification as Record<string, unknown>
      : undefined;
    const asStr = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
    return {
      ...(rawPayload as unknown as PushPayload),
      title: asStr(rawPayload.title) ?? asStr(notification?.title),
      body: asStr(rawPayload.body) ?? asStr(notification?.body),
      image: asStr(rawPayload.image) ?? asStr(notification?.image),
    };
  };

  const traceValue = (payload: PushPayload, key: 'runId' | 'probeId'): string | undefined => {
    const val = payload.data?.[key];
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  };

  const useInProcess = env !== undefined;
  if (useInProcess) {
    const requireProvider = () => {
      const config = parseConfig(env);
      const provider = getPushSender(config.push, env);
      if (!provider) {
        throw new Error('Push notifications are not configured.');
      }
      return provider;
    };

    const resolveDb = async () => {
      const db = resolveAuthDb(env as unknown as Record<string, unknown>);
      await db.ensureAuthSchema();
      return db;
    };

    return {
      async send(userId, rawPayload) {
        const provider = requireProvider();
        const db = await resolveDb();
        const devices = await db.getDevicesForUser(userId);
        if (devices.length === 0) return { sent: 0, failed: 0, removed: 0 };

        const payload = normalizePushPayload(rawPayload);
        const results = await mapSettledWithConcurrency(
          devices,
          FCM_SEND_CONCURRENCY,
          async (device) => {
            const result = await provider.send({
              token: device.token,
              platform: device.platform,
              payload,
            });
            return { device, result };
          },
        );

        let sent = 0;
        let failed = 0;
        let removed = 0;
        const kv = getInternalKv(env);
        const logPromises: Array<Promise<unknown>> = [];

        for (const settled of results) {
          if (settled.status === 'rejected') {
            failed++;
            continue;
          }
          const { device: { deviceId, token, platform }, result } = settled.value;
          const wasRemoved = !result.success && result.remove && await db.removeInvalidToken(userId, deviceId, token);
          if (result.success) sent++;
          else if (wasRemoved) removed++;
          else failed++;

          if (kv) {
            const logEntry: PushLogEntry = {
              sentAt: new Date().toISOString(),
              userId,
              platform,
              status: result.success ? 'sent' : (wasRemoved ? 'removed' : 'failed'),
              collapseId: payload.collapseId,
              error: result.error,
              runId: traceValue(payload, 'runId'),
              probeId: traceValue(payload, 'probeId'),
              title: payload.title,
              body: payload.body,
              target: deviceId,
            };
            logPromises.push(storePushLog(kv, userId, logEntry));
          }
        }
        if (logPromises.length > 0) runWaitUntil(Promise.allSettled(logPromises));
        return { sent, failed, removed };
      },

      async sendMany(userIds, rawPayload) {
        const provider = requireProvider();
        if (userIds.length === 0) return { sent: 0, failed: 0, removed: 0 };

        const db = await resolveDb();
        const payload = normalizePushPayload(rawPayload);
        const allTokens: Array<{ userId: string; deviceId: string; token: string; platform: string }> = [];
        if (typeof db.getDevicesForUsers === 'function') {
          for (let i = 0; i < userIds.length; i += 100) {
            const devices = await db.getDevicesForUsers(userIds.slice(i, i + 100));
            for (const d of devices) {
              allTokens.push({ userId: d.userId, deviceId: d.deviceId, token: d.token, platform: d.platform });
            }
          }
        } else {
          for (const uid of userIds) {
            const devices = await db.getDevicesForUser(uid);
            for (const d of devices) {
              allTokens.push({ userId: uid, deviceId: d.deviceId, token: d.token, platform: d.platform });
            }
          }
        }
        if (allTokens.length === 0) return { sent: 0, failed: 0, removed: 0 };

        let sent = 0;
        let failed = 0;
        let removed = 0;
        const kv = getInternalKv(env);
        const logPromises: Array<Promise<unknown>> = [];

        for (let i = 0; i < allTokens.length; i += 500) {
          const chunk = allTokens.slice(i, i + 500);
          const results = await mapSettledWithConcurrency(
            chunk,
            FCM_SEND_CONCURRENCY,
            async (entry) => {
              const result = await provider.send({ token: entry.token, platform: entry.platform, payload });
              return { ...entry, result };
            },
          );
          for (const settled of results) {
            if (settled.status === 'rejected') {
              failed++;
              continue;
            }
            const { userId, deviceId, token, platform, result } = settled.value;
            const wasRemoved = !result.success && result.remove && await db.removeInvalidToken(userId, deviceId, token);
            if (result.success) sent++;
            else if (wasRemoved) removed++;
            else failed++;

            if (kv) {
              const logEntry: PushLogEntry = {
                sentAt: new Date().toISOString(),
                userId,
                platform,
                status: result.success ? 'sent' : (wasRemoved ? 'removed' : 'failed'),
                collapseId: payload.collapseId,
                error: result.error,
                runId: traceValue(payload, 'runId'),
                probeId: traceValue(payload, 'probeId'),
                title: payload.title,
                body: payload.body,
                target: deviceId,
              };
              logPromises.push(storePushLog(kv, userId, logEntry));
            }
          }
        }
        if (logPromises.length > 0) runWaitUntil(Promise.allSettled(logPromises));
        return { sent, failed, removed };
      },

      async sendToToken(token, rawPayload, platform = 'web') {
        const provider = requireProvider();
        const payload = normalizePushPayload(rawPayload);
        const result = await provider.send({ token, platform, payload });
        const kv = getInternalKv(env);
        if (kv) {
          const logEntry: PushLogEntry = {
            sentAt: new Date().toISOString(),
            userId: '__direct-token__',
            platform,
            status: result.success ? 'sent' : (result.remove ? 'removed' : 'failed'),
            collapseId: payload.collapseId,
            error: result.error,
            runId: traceValue(payload, 'runId'),
            probeId: traceValue(payload, 'probeId'),
            title: payload.title,
            body: payload.body,
            target: await redactPushToken(token),
          };
          runWaitUntil(storePushLog(kv, '__direct-token__', logEntry));
        }
        return {
          sent: result.success ? 1 : 0,
          failed: result.success ? 0 : 1,
          ...(result.error ? { error: result.error } : {}),
        };
      },

      async sendToTopic(topic, rawPayload) {
        const provider = requireProvider();
        const payload = normalizePushPayload(rawPayload);
        const result = await provider.sendToTopic(topic, payload);
        const kv = getInternalKv(env);
        if (kv) {
          const logEntry: PushLogEntry = {
            sentAt: new Date().toISOString(),
            userId: `topic:${topic}`,
            platform: 'topic',
            status: result.success ? 'sent' : 'failed',
            collapseId: payload.collapseId,
            error: result.error,
            runId: traceValue(payload, 'runId'),
            probeId: traceValue(payload, 'probeId'),
            title: payload.title,
            body: payload.body,
            topic,
          };
          runWaitUntil(storePushLog(kv, `topic:${topic}`, logEntry));
        }
        return { success: result.success, ...(result.error ? { error: result.error } : {}) };
      },

      async broadcast(rawPayload) {
        const provider = requireProvider();
        const payload = normalizePushPayload(rawPayload);
        const result = await provider.broadcast(payload);
        const kv = getInternalKv(env);
        if (kv) {
          const logEntry: PushLogEntry = {
            sentAt: new Date().toISOString(),
            userId: 'broadcast:all',
            platform: 'broadcast',
            status: result.success ? 'sent' : 'failed',
            collapseId: payload.collapseId,
            error: result.error,
            runId: traceValue(payload, 'runId'),
            probeId: traceValue(payload, 'probeId'),
            title: payload.title,
            body: payload.body,
          };
          runWaitUntil(storePushLog(kv, 'broadcast:all', logEntry));
        }
        return { success: result.success, ...(result.error ? { error: result.error } : {}) };
      },

      async getTokens(userId) {
        const db = await resolveDb();
        const devices = await db.getDevicesForUser(userId);
        return devices.map(({ deviceId, platform, updatedAt, deviceInfo, metadata }) => ({
          deviceId,
          platform,
          updatedAt,
          ...(deviceInfo ? { deviceInfo } : {}),
          ...(metadata ? { metadata } : {}),
        }));
      },

      async getLogs(userId, limit = 50) {
        return getPushLogs(requireInternalKv(env), userId, Math.min(limit, 100));
      },
    };
  }

  const postPush = async (path: string, body: Record<string, unknown>, label: string) => {
    const { url, key: sk } = requireWorkerUrl(label, workerUrl, serviceKey);
    const res = await fetch(`${url}/api/push/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': sk },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ message: `${label} failed` }))) as {
        message: string;
      };
      throw new Error(err.message);
    }
    return res.json();
  };

  const getPush = async (path: string, label: string) => {
    const { url, key: sk } = requireWorkerUrl(label, workerUrl, serviceKey);
    const res = await fetch(`${url}/api/push/${path}`, {
      method: 'GET',
      headers: { 'X-FlareBase-Service-Key': sk },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ message: `${label} failed` }))) as {
        message: string;
      };
      throw new Error(err.message);
    }
    return res.json();
  };

  return {
    async send(userId, payload) {
      return postPush('send', { userId, payload }, 'push.send') as Promise<{
        sent: number;
        failed: number;
        removed: number;
      }>;
    },
    async sendMany(userIds, payload) {
      return postPush('send-many', { userIds, payload }, 'push.sendMany') as Promise<{
        sent: number;
        failed: number;
        removed: number;
      }>;
    },
    async sendToToken(token, payload, platform?) {
      return postPush(
        'send-to-token',
        { token, payload, platform },
        'push.sendToToken',
      ) as Promise<{ sent: number; failed: number; error?: string }>;
    },
    async sendToTopic(topic, payload) {
      return postPush('send-to-topic', { topic, payload }, 'push.sendToTopic') as Promise<{
        success: boolean;
        error?: string;
      }>;
    },
    async broadcast(payload) {
      return postPush('broadcast', { payload }, 'push.broadcast') as Promise<{
        success: boolean;
        error?: string;
      }>;
    },
    async getTokens(userId) {
      const data = (await getPush(
        `tokens?userId=${encodeURIComponent(userId)}`,
        'push.getTokens',
      )) as {
        items: Array<{
          deviceId: string;
          platform: string;
          updatedAt: string;
          deviceInfo?: Record<string, string>;
          metadata?: Record<string, unknown>;
        }>;
      };
      return data.items;
    },
    async getLogs(userId, limit?) {
      const params = new URLSearchParams({ userId });
      if (limit !== undefined) params.set('limit', String(limit));
      const data = (await getPush(`logs?${params}`, 'push.getLogs')) as {
        items: Array<{
          sentAt: string;
          userId: string;
          platform: string;
          status: string;
          collapseId?: string;
          error?: string;
        }>;
      };
      return data.items;
    },
  };
}
