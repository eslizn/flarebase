/**
 * @flarebase/plugin-core — Plugin definition API for FlareBase.
 *
 * Explicit import pattern — plugins are factory functions that return PluginInstance.
 *
 * @example
 * ```typescript
 * // Plugin author (e.g. @flarebase/plugin-stripe/server/src/index.ts)
 * import { definePlugin } from '@flarebase/plugin-core';
 *
 * interface StripeConfig { secretKey: string; webhookSecret: string; currency?: string }
 *
 * export const stripePlugin = definePlugin<StripeConfig>({
 *   name: '@flarebase/plugin-stripe',
 *   tables: { customers: { schema: { ... } } },
 *   functions: {
 *     'create-checkout': {
 *       trigger: { type: 'http', method: 'POST' },
 *       handler: async (ctx) => {
 *         const key = ctx.pluginConfig.secretKey;  // ← typed
 *         return Response.json({ ok: true });
 *       },
 *     },
 *   },
 *   hooks: {
 *     afterSignUp: async (ctx) => { /* ... *​/ },
 *   },
 * });
 *
 * // App developer (flarebase.config.ts)
 * import { stripePlugin } from '@flarebase/plugin-stripe';
 * export default defineConfig({
 *   plugins: [ stripePlugin({ secretKey: process.env.STRIPE_SECRET_KEY! }) ],
 * });
 * ```
 */

import { CURRENT_PLUGIN_API_VERSION, FlareBaseError } from '@flarebase/shared';
import type {
  AdminAuthContext,
  AdminMenuItem,
  D1DatabaseLike,
  FunctionActorProxy,
  FunctionSqlProxy,
  PluginInstance,
  PluginManifest,
  TableConfig,
  FunctionDefinition,
  AuthTrigger,
  StorageTrigger,
} from '@flarebase/shared';

export { CURRENT_PLUGIN_API_VERSION as FLAREBASE_PLUGIN_API_VERSION } from '@flarebase/shared';

/** The primary-table operations supported by plugin handlers. */
export interface PluginTableQuery {
  getFirst(): Promise<Record<string, unknown> | null>;
  getList(): Promise<{ items: Record<string, unknown>[] }>;
  count(): Promise<number>;
  where(field: string, operator: string, value: unknown): PluginTableQuery;
  limit(n: number): PluginTableQuery;
}

export interface PluginTableProxy extends PluginTableQuery {
  insert(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  update(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  delete(id: string): Promise<void>;
  getOne(id: string): Promise<Record<string, unknown>>;
  searchRelated(input: unknown): Promise<unknown>;
}

// ─── Admin Auth Context (matches server AdminAuthContext 1:1) ───

export type PluginAdminAuthContext = AdminAuthContext;

// ─── Full Plugin Admin Context (shared across function, auth hook, and storage hook contexts) ───

/**
 * Full admin surface available in plugin contexts.
 * Matches server FunctionAdminContext — all operations bypass access rules.
 */
export interface PluginAdminContext {
  /** Access a configured table in the primary database. */
  table(name: string): PluginTableProxy;
  /** Raw primary Cloudflare D1 binding. */
  readonly d1: D1DatabaseLike;
  /** Lightweight parameterized SQL helper backed by the primary D1 binding. */
  readonly sql: FunctionSqlProxy;
  /** Admin user management. */
  auth: PluginAdminAuthContext;
  /** Server-side broadcast to a realtime channel. */
  broadcast(channel: string, event: string, payload?: Record<string, unknown>): Promise<void>;
  /** Inter-function calls. */
  functions: { call(name: string, data?: unknown): Promise<unknown> };
  /** KV namespace access. */
  kv(namespace: string): PluginKvProxy;
  /** Vectorize index access. */
  vector(index: string): PluginVectorProxy;
  /** Address a keyed stateful actor declared under config.actors. */
  actor(name: string): FunctionActorProxy;
  /** Push notification management. */
  push: PluginPushProxy;
}

// ─── KV / Vectorize Proxies (matches server 1:1) ───

export interface PluginKvProxy {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ttl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ keys: string[]; cursor?: string }>;
}

export interface PluginVectorProxy {
  /** Insert or update vectors. */
  upsert(
    vectors: Array<{
      id: string;
      values: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>,
  ): Promise<{ ok: true; count?: number; mutationId?: string }>;
  /** Insert new vectors (fails if ID exists). */
  insert(
    vectors: Array<{
      id: string;
      values: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>,
  ): Promise<{ ok: true; count?: number; mutationId?: string }>;
  /** Semantic search by vector. */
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
  /** Find similar vectors by an existing vector ID. */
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
  /** Retrieve vectors by IDs. */
  getByIds(ids: string[]): Promise<
    Array<{
      id: string;
      values?: number[];
      metadata?: Record<string, unknown>;
      namespace?: string;
    }>
  >;
  /** Delete vectors by IDs. */
  delete(ids: string[]): Promise<{ ok: true; count?: number; mutationId?: string }>;
  /** Get index metadata (dimensions, vector count, metric). */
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

// ─── Push Proxy (matches server 1:1) ───

export interface PluginPushProxy {
  send(
    userId: string,
    payload: Record<string, unknown>,
  ): Promise<{ sent: number; failed: number; removed: number }>;
  sendMany(
    userIds: string[],
    payload: Record<string, unknown>,
  ): Promise<{ sent: number; failed: number; removed: number }>;
  getTokens(
    userId: string,
  ): Promise<
    Array<{
      deviceId: string;
      platform: string;
      updatedAt: string;
      deviceInfo?: Record<string, string>;
      metadata?: Record<string, unknown>;
    }>
  >;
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
  sendToToken(
    token: string,
    payload: Record<string, unknown>,
    platform?: string,
  ): Promise<{ sent: number; failed: number; error?: string }>;
  sendToTopic(
    topic: string,
    payload: Record<string, unknown>,
  ): Promise<{ success: boolean; error?: string }>;
  broadcast(payload: Record<string, unknown>): Promise<{ success: boolean; error?: string }>;
}

// ─── Plugin Function Context (matches server FunctionContext + FunctionAdminContext) ───

/**
 * Context passed to plugin function handlers.
 * Uses the server function context with the public plugin admin surface.
 *
 * @typeParam TConfig - Plugin config shape from definePlugin<TConfig>()
 */
export interface PluginFunctionContext<TConfig = Record<string, unknown>> {
  /** Keep background work alive after the function response is returned. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** The incoming HTTP request. */
  request: Request;
  /** Authenticated user (null if unauthenticated). */
  auth: {
    id: string;
    email?: string;
    role?: string;
    sessionId?: string;
    isAnonymous?: boolean;
    custom?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  } | null;
  /** Validated Service Key metadata when request passed config.serviceKeys validation. */
  serviceKey?: { kid: string; tier: 'root' | 'scoped'; scopes: string[] } | null;
  /** Plugin-specific config — typed via definePlugin<TConfig>(). Injected by factory closure. */
  pluginConfig: TConfig;
  /** Route parameters extracted from trigger path (e.g. `/stripe/[id]` → `{ id: '...' }`). */
  params: Record<string, string>;
  /** Server-side FlareBase admin client (admin-level access — bypasses access rules). */
  admin: PluginAdminContext;
  /** The committed business table and operation for DB triggers. */
  trigger?: {
    table?: string;
    event?: 'insert' | 'update' | 'delete';
  };
  /** Trigger data (before/after for DB triggers). */
  data?: { before?: Record<string, unknown>; after?: Record<string, unknown> };
}

// ─── Plugin Storage Hook Context ───

/**
 * Context passed to plugin storage hook handlers.
 * Storage hooks receive file metadata only — NO file content (Worker 128MB memory limit).
 * Blocking hooks (`before*`) can throw to reject. Non-blocking hooks (`after*`) run via waitUntil.
 */
export interface PluginStorageHookContext<TConfig = Record<string, unknown>> {
  file: {
    key: string;
    bucket: string;
    size: number;
    contentType: string;
    etag?: string;
    uploadedAt?: string;
    uploadedBy?: string | null;
    customMetadata?: Record<string, string>;
  };
  /** Authenticated user who performed the action (null for service key or unauthenticated). */
  auth: { id: string; email?: string } | null;
  /** Plugin-specific config injected by factory closure. */
  pluginConfig: TConfig;
  /** Server-side admin client — access to DB, KV, Vectorize, push, etc. */
  admin: PluginAdminContext;
}

// ─── Plugin Hook Context (matches server auth hook context) ───

/**
 * Context passed to plugin auth hook handlers.
 * Mirrors the server's executeAuthHook context with full admin access.
 */
export interface PluginHookContext<TConfig = Record<string, unknown>> {
  request: Request;
  auth: null;
  /** Server-side admin client with full resource access. */
  admin: PluginAdminContext;
  data: { after: Record<string, unknown> };
  pluginConfig: TConfig;
}

// ─── Plugin Hooks (auth + storage lifecycle events) ───

export interface PluginHooks<TConfig = Record<string, unknown>> {
  // Auth hooks — sign up / sign in
  /** Before user creation. Throw to reject signup. 5s timeout. */
  beforeSignUp?: (ctx: PluginHookContext<TConfig>) => Promise<Record<string, unknown> | void>;
  /** After user creation. Non-blocking (waitUntil). */
  afterSignUp?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  /** Before session creation. Throw to reject signin. 5s timeout. */
  beforeSignIn?: (ctx: PluginHookContext<TConfig>) => Promise<Record<string, unknown> | void>;
  /** After session creation. Non-blocking (waitUntil). */
  afterSignIn?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  /** On JWT refresh. Return a plain object of claim overrides. 5s timeout. */
  onTokenRefresh?: (ctx: PluginHookContext<TConfig>) => Promise<Record<string, unknown> | void>;
  // Auth hooks — password reset
  /** Before password reset. Throw to reject. 5s timeout. */
  beforePasswordReset?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  /** After password reset. Non-blocking (waitUntil). */
  afterPasswordReset?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  // Auth hooks — sign out
  /** Before sign out. Throw to reject. 5s timeout. */
  beforeSignOut?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  /** After sign out. Non-blocking (waitUntil). */
  afterSignOut?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  // Auth hooks — account lifecycle
  /** On account deletion. Non-blocking (waitUntil). */
  onDeleteAccount?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  /** On email verification. Non-blocking (waitUntil). */
  onEmailVerified?: (ctx: PluginHookContext<TConfig>) => Promise<void>;
  // Storage hooks — blocking (before*: throw to reject, 5s timeout)
  /** Before upload. Return Record<string,string> to merge custom metadata. Throw to reject. 5s timeout. */
  beforeUpload?: (ctx: PluginStorageHookContext<TConfig>) => Promise<Record<string, string> | void>;
  /** Before file deletion. Throw to reject. 5s timeout. */
  beforeDelete?: (ctx: PluginStorageHookContext<TConfig>) => Promise<void>;
  /** Before file download. Throw to reject. 5s timeout. */
  beforeDownload?: (ctx: PluginStorageHookContext<TConfig>) => Promise<void>;
  // Storage hooks — non-blocking (fire-and-forget via waitUntil)
  // NOTE: presigned URL direct uploads bypass the server and do NOT trigger afterUpload.
  /** After upload. Non-blocking (waitUntil). Receives final R2 metadata. */
  afterUpload?: (ctx: PluginStorageHookContext<TConfig>) => Promise<void>;
  /** After deletion. Non-blocking (waitUntil). */
  afterDelete?: (ctx: PluginStorageHookContext<TConfig>) => Promise<void>;
  /** On metadata update. Non-blocking (waitUntil). */
  onMetadataUpdate?: (ctx: PluginStorageHookContext<TConfig>) => Promise<void>;
}

// ─── Plugin Definition ───

export interface PluginDefinition<TConfig = Record<string, unknown>> {
  /** Plugin unique name (e.g. '@flarebase/plugin-stripe'). */
  name: string;
  /**
   * Public plugin contract version.
   * Defaults to the current runtime contract when omitted.
   */
  pluginApiVersion?: number;
  /** Plugin release metadata (e.g. '1.0.0'). */
  version?: string;
  /** Serializable metadata used by CLI/docs tooling. */
  manifest?: PluginManifest;
  /** Tables in the primary database, using their declared names. */
  tables?: Record<string, TableConfig>;
  /** Functions in the project's function registry, using their declared names. */
  functions?: Record<
    string,
    Omit<FunctionDefinition, 'handler'> & {
      handler: (ctx: PluginFunctionContext<TConfig>) => Promise<Response | unknown>;
    }
  >;
  /** Auth + storage hooks. */
  hooks?: PluginHooks<TConfig>;
  /** Optional Admin Dashboard menu contributions (app config overrides matching id). */
  adminMenu?: AdminMenuItem[];
}

// ─── definePlugin() — Factory Pattern ───

/**
 * Define an FlareBase plugin. Returns a factory function that takes user config
 * and returns a PluginInstance for use in flarebase.config.ts.
 *
 * The factory closure captures userConfig so every handler receives pluginConfig
 * without the server needing to know about plugins.
 *
 * @typeParam TConfig - Shape of the plugin config
 *
 * @example
 * ```typescript
 * export const stripePlugin = definePlugin<{ secretKey: string }>({
 *   name: '@flarebase/plugin-stripe',
 *   tables: { customers: { schema: { ... } } },
 *   functions: {
 *     'create-checkout': {
 *       trigger: { type: 'http', method: 'POST' },
 *       handler: async (ctx) => {
 *         const key = ctx.pluginConfig.secretKey;  // typed, injected by closure
 *         return Response.json({ ok: true });
 *       },
 *     },
 *   },
 * });
 * ```
 */
export function definePlugin<TConfig>(
  definition: PluginDefinition<TConfig>,
): (userConfig: TConfig) => PluginInstance {
  if (Object.hasOwn(definition, 'dbBlock') || Object.hasOwn(definition, 'provider')) {
    throw new Error(`Plugin '${definition.name}': dbBlock and provider have been removed. Plugin tables use the primary database.`);
  }
  return (userConfig: TConfig): PluginInstance => {
    // Wrap function handlers with pluginConfig closure while preserving all security/trigger fields.
    const functions: Record<string, FunctionDefinition> = {};
    if (definition.functions) {
      for (const [name, def] of Object.entries(definition.functions)) {
        functions[name] = {
          ...def,
          handler: async (ctx: unknown) => {
            const scopedCtx =
              ctx && typeof ctx === 'object'
                ? { ...(ctx as Record<string, unknown>), pluginConfig: userConfig }
                : { pluginConfig: userConfig };
            return def.handler(scopedCtx as PluginFunctionContext<TConfig>);
          },
        };
      }
    }

    // Wrap auth + storage hooks with pluginConfig closure
    const hooks: PluginInstance['hooks'] = {};
    if (definition.hooks) {
      for (const [event, hookFn] of Object.entries(definition.hooks)) {
        if (hookFn) {
          hooks[event as AuthTrigger['event'] | StorageTrigger['event']] = async (ctx: unknown) => {
            const scopedCtx =
              ctx && typeof ctx === 'object'
                ? { ...(ctx as Record<string, unknown>), pluginConfig: userConfig }
                : { pluginConfig: userConfig };
            return (hookFn as (ctx: unknown) => Promise<unknown>)(scopedCtx);
          };
        }
      }
    }

    return {
      name: definition.name,
      pluginApiVersion: definition.pluginApiVersion ?? CURRENT_PLUGIN_API_VERSION,
      version: definition.version,
      manifest: definition.manifest,
      config: userConfig as Record<string, unknown>,
      tables: definition.tables,
      functions: Object.keys(functions).length > 0 ? functions : undefined,
      hooks: Object.keys(hooks).length > 0 ? hooks : undefined,
      ...(definition.adminMenu ? { adminMenu: definition.adminMenu } : {}),
    };
  };
}

// ─── Testing Utilities ───

/**
 * Create a mock PluginFunctionContext for unit testing plugin handlers.
 *
 * @example
 * ```typescript
 * import { createMockContext } from '@flarebase/plugin-core';
 *
 * const ctx = createMockContext({
 *   auth: { id: 'user-1' },
 *   pluginConfig: { secretKey: 'sk_test_xxx' },
 *   body: { priceId: 'price_xxx' },
 * });
 * const response = await myHandler(ctx);
 * expect(response.status).toBe(200);
 * ```
 */
export function createMockContext<TConfig = Record<string, unknown>>(options?: {
  auth?: PluginFunctionContext['auth'];
  pluginConfig?: TConfig;
  params?: Record<string, string>;
  body?: unknown;
  method?: string;
  url?: string;
  headers?: Record<string, string>;
}): PluginFunctionContext<TConfig> {
  const method = options?.method ?? 'POST';
  const url = options?.url ?? 'http://localhost:8787/api/functions/test';
  const headers = new Headers(options?.headers);
  if (options?.body !== undefined) headers.set('Content-Type', 'application/json');

  const request = new Request(url, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  // In-memory table store for testing
  const stores = new Map<string, Map<string, Record<string, unknown>>>();

  function createTableProxy(
    name: string,
    matches: (row: Record<string, unknown>) => boolean = () => true,
    max?: number,
  ): PluginTableProxy {
    const store = stores.get(name) ?? new Map<string, Record<string, unknown>>();
    stores.set(name, store);
    const getOne = async (id: string) => {
      const item = store.get(id);
      if (!item) throw new FlareBaseError(404, `Record '${id}' was not found.`);
      return structuredClone(item);
    };
    const select = () => Array.from(store.values()).filter(matches);
    return {
      async insert(data) {
        const id = typeof data.id === 'string' ? data.id : crypto.randomUUID();
        if (store.has(id)) throw new FlareBaseError(409, `Record '${id}' already exists.`);
        const now = new Date().toISOString();
        const item = { ...structuredClone(data), id, createdAt: now, updatedAt: now };
        store.set(id, item);
        return structuredClone(item);
      },
      async update(id, data) {
        const existing = await getOne(id);
        const item = {
          ...existing,
          ...structuredClone(data),
          id,
          createdAt: existing.createdAt,
          updatedAt: new Date().toISOString(),
        };
        store.set(id, item);
        return structuredClone(item);
      },
      async delete(id) {
        await getOne(id);
        store.delete(id);
      },
      getOne,
      async getFirst() {
        return structuredClone(select()[0] ?? null);
      },
      async getList() {
        const selected = select();
        return { items: structuredClone(max === undefined ? selected : selected.slice(0, max)) };
      },
      async count() {
        return select().length;
      },
      async searchRelated() {
        throw new Error('createMockContext does not implement related search. Use an integration test for this query.');
      },
      where(field, operator, value) {
        if (operator !== '==' && operator !== '!=') {
          throw new Error(`createMockContext does not implement '${operator}'. Use an integration test for this query.`);
        }
        return createTableProxy(name, (row) => matches(row) &&
          (operator === '==' ? row[field] === value : row[field] !== value), max);
      },
      limit(n) {
        if (!Number.isInteger(n) || n < 0) {
          throw new RangeError('limit must be a non-negative integer.');
        }
        return createTableProxy(name, matches, n);
      },
    };
  }

  const mockAuth: PluginAdminAuthContext = {
    async getUser() {
      return {};
    },
    async listUsers() {
      return { users: [] };
    },
    async createUser() {
      return {};
    },
    async updateUser() {
      return {};
    },
    async deleteUser() {},
    async setCustomClaims() {},
    async revokeAllSessions() {},
    async getUserByExternalIdentity() {
      return null;
    },
    async upsertExternalIdentity() {
      return { user: {}, created: false };
    },
    async createSession(userId) {
      return { user: { id: userId }, accessToken: '', refreshToken: '', sessionId: '' };
    },
    async exchangeWeChatMiniProgramCode() {
      return { openid: '' };
    },
  };

  const mockPush: PluginPushProxy = {
    async send() {
      return { sent: 0, failed: 0, removed: 0 };
    },
    async sendMany() {
      return { sent: 0, failed: 0, removed: 0 };
    },
    async getTokens() {
      return [];
    },
    async getLogs() {
      return [];
    },
    async sendToToken() {
      return { sent: 0, failed: 0 };
    },
    async sendToTopic() {
      return { success: true };
    },
    async broadcast() {
      return { success: true };
    },
  };

  const mockAdmin: PluginAdminContext = {
    table: createTableProxy,
    d1: {
      prepare() {
        const stmt = {
          bind: () => stmt,
          first: async () => null,
          run: async () => ({ success: true, meta: {}, results: [] }),
          all: async () => ({ results: [], success: true, meta: {} }),
          raw: async () => [],
        };
        return stmt;
      },
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
    },
    sql: {
      query: async () => [],
      first: async () => null,
      run: async () => ({ changes: 0 }),
      batch: async () => [],
    },
    auth: mockAuth,
    async broadcast() {},
    functions: {
      async call() {
        return {};
      },
    },
    kv() {
      return {
        async get() {
          return null;
        },
        async set() {},
        async delete() {},
        async list() {
          return { keys: [] };
        },
      };
    },
    vector() {
      return {
        async upsert() {
          return { ok: true as const, count: 0 };
        },
        async insert() {
          return { ok: true as const, count: 0 };
        },
        async search() {
          return [];
        },
        async queryById() {
          return [];
        },
        async getByIds() {
          return [];
        },
        async delete() {
          return { ok: true as const, count: 0 };
        },
        async describe() {
          return { vectorCount: 0, dimensions: 0, metric: 'cosine' };
        },
      };
    },
    actor() {
      return {
        id() {
          return {
            async call<TResult = unknown>() {
              return undefined as TResult;
            },
          };
        },
      };
    },
    push: mockPush,
  };

  return {
    waitUntil: () => {},
    request,
    auth: options?.auth ?? null,
    pluginConfig: (options?.pluginConfig ?? {}) as TConfig,
    params: options?.params ?? {},
    admin: mockAdmin,
  };
}

// ─── Client SDK Base ───

/**
 * Base interface for plugin client SDKs.
 * Use this as a guide when creating typed client wrappers.
 *
 * @example
 * ```typescript
 * import type { PluginClientFactory } from '@flarebase/plugin-core';
 *
 * interface StripeClient { createCheckout(params: CheckoutParams): Promise<CheckoutResult>; }
 *
 * export const createStripePlugin: PluginClientFactory<StripeClient> = (client) => ({
 *   async createCheckout(params) {
 *     return client.functions.call('create-checkout', params) as Promise<CheckoutResult>;
 *   },
 * });
 * ```
 */
export interface PluginClientHost {
  table(name: string): unknown;
  functions: { call(name: string, data?: unknown): Promise<unknown> };
}

export type PluginClientFactory<T> = (client: PluginClientHost) => T;
