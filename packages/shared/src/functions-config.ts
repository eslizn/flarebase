import type { TableConfig } from "./config-types.js";
import type { AdminMenuItem } from "./admin-config.js";
import type { RoomTableProxy } from "./room-config.js";

/** Minimal structural contract compatible with Cloudflare D1PreparedStatement. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<{ success?: boolean; meta?: Record<string, unknown>; results?: unknown[] }>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[]; success?: boolean; meta?: Record<string, unknown> }>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

/** Minimal structural contract compatible with Cloudflare D1Database. */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ results?: T[]; success?: boolean; meta?: Record<string, unknown> }>>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

/** Lightweight parameterized SQL helper backed by the primary D1 binding. */
export interface FunctionSqlProxy {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number; lastRowId?: number }>;
  batch<T = Record<string, unknown>>(
    statements: Array<{ sql: string; params?: unknown[] }>,
  ): Promise<Array<{ results: T[] }>>;
}

/** KV proxy available in trusted server contexts (Functions, Rooms, Actors). */
export interface FunctionKvProxy {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ttl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ keys: string[]; cursor?: string }>;
}

/** Input for upserting a trusted external-provider identity into FlareBase auth. */
export interface UpsertExternalIdentityInput {
  /** Non-empty external identity provider identifier (1-64 chars). */
  provider: string;
  /** External unique subject identifier within the provider (1-255 chars). */
  providerUserId: string;
  /** Optional stable FlareBase user ID applied only when creating a new user. */
  userId?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  role?: string;
  locale?: string;
  customClaims?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  appMetadata?: Record<string, unknown>;
}

/** Admin auth surface available in trusted server contexts. */
export interface AdminAuthContext {
  getUser(userId: string): Promise<Record<string, unknown>>;
  listUsers(options?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ users: Record<string, unknown>[]; cursor?: string }>;
  createUser(data: {
    email: string;
    password: string;
    displayName?: string;
    role?: string;
  }): Promise<Record<string, unknown>>;
  updateUser(userId: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteUser(userId: string): Promise<void>;
  setCustomClaims(userId: string, claims: Record<string, unknown>): Promise<void>;
  revokeAllSessions(userId: string): Promise<void>;
  getUserByExternalIdentity(
    provider: string,
    providerUserId: string,
  ): Promise<Record<string, unknown> | null>;
  upsertExternalIdentity(input: UpsertExternalIdentityInput): Promise<{
    user: Record<string, unknown>;
    created: boolean;
  }>;
  createSession(
    userId: string,
    options?: {
      ip?: string;
      userAgent?: string;
      customClaims?: Record<string, unknown>;
    },
  ): Promise<{
    user: Record<string, unknown>;
    accessToken: string;
    refreshToken: string;
    sessionId: string;
  }>;
  exchangeWeChatMiniProgramCode(code: string): Promise<{
    openid: string;
    unionid?: string;
  }>;
}

/** Minimal structural contract compatible with Cloudflare Durable Object SqlStorageCursor. */
export interface SqlStorageCursorLike<T = Record<string, unknown>> extends Iterable<T> {
  toArray(): T[];
  one(): T;
  raw<U = unknown[]>(): IterableIterator<U>;
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** Minimal structural contract compatible with Cloudflare Durable Object SqlStorage. */
export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursorLike<T>;
  readonly databaseSize: number;
}

/** Minimal structural contract compatible with Cloudflare DurableObjectStorage. */
export interface DurableObjectStorageLike {
  readonly sql: SqlStorageLike;
  get<T = unknown>(key: string, options?: Record<string, unknown>): Promise<T | undefined>;
  get<T = unknown>(keys: string[], options?: Record<string, unknown>): Promise<Map<string, T>>;
  put<T = unknown>(key: string, value: T, options?: Record<string, unknown>): Promise<void>;
  put<T = unknown>(entries: Record<string, T>, options?: Record<string, unknown>): Promise<void>;
  delete(key: string, options?: Record<string, unknown>): Promise<boolean>;
  delete(keys: string[], options?: Record<string, unknown>): Promise<number>;
  deleteAll(options?: Record<string, unknown>): Promise<void>;
  list<T = unknown>(options?: {
    start?: string;
    startAfter?: string;
    end?: string;
    prefix?: string;
    reverse?: boolean;
    limit?: number;
  }): Promise<Map<string, T>>;
  getAlarm(options?: Record<string, unknown>): Promise<number | null>;
  setAlarm(scheduledTime: number | Date, options?: Record<string, unknown>): Promise<void>;
  deleteAlarm(options?: Record<string, unknown>): Promise<void>;
  transactionSync<T>(closure: () => T): T;
  transaction<T>(closure: (txn: unknown) => Promise<T>): Promise<T>;
  sync(): Promise<void>;
}

/** Semantic alarm API for stateful actors backed by DurableObjectStorage alarms. */
export interface ActorAlarmApi {
  set(scheduledTime: number | Date): Promise<void>;
  get(): Promise<number | null>;
  delete(): Promise<void>;
}

/** Metadata passed by Cloudflare when waking an actor via its scheduled alarm. */
export interface ActorAlarmInfo {
  retryCount: number;
  isRetry: boolean;
}

/** Handle bound to a single keyed actor instance. */
export interface FunctionActorStub {
  call<TResult = unknown>(method: string, payload?: unknown): Promise<TResult>;
}

/** Proxy for addressing keyed instances of a registered actor. */
export interface FunctionActorProxy {
  id(key: string): FunctionActorStub;
}

/** Trusted server admin context exposed inside actor handlers. */
export interface ActorAdminContext {
  table<T = Record<string, unknown>>(name: string): RoomTableProxy<T>;
  readonly d1: D1DatabaseLike;
  readonly sql: FunctionSqlProxy;
  readonly auth: AdminAuthContext;
  broadcast(channel: string, event: string, payload?: Record<string, unknown>): Promise<void>;
  functions: {
    call(name: string, data?: unknown): Promise<unknown>;
  };
  kv(namespace: string): FunctionKvProxy;
  actor(name: string): FunctionActorProxy;
  push: {
    send(userId: string, payload: Record<string, unknown>): Promise<{ sent: number; failed: number; removed: number }>;
    sendMany(userIds: string[], payload: Record<string, unknown>): Promise<{ sent: number; failed: number; removed: number }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Runtime context passed to ActorDefinition.onCall and ActorDefinition.onAlarm. */
export interface ActorContext<
  TMemory extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Registered actor name in config.actors. */
  readonly name: string;
  /** Instance routing key. */
  readonly key: string;
  /** Mutable in-memory object shared across calls while this DO instance remains warm. */
  readonly memory: TMemory;
  /** Native DO SQLite interface (equivalent to ctx.storage.sql). */
  readonly sql: SqlStorageLike;
  /** Native DO persistent storage (SQLite, KV, transactions, alarms). */
  readonly storage: DurableObjectStorageLike;
  /** Semantic alarm helper delegating to storage.setAlarm / getAlarm / deleteAlarm. */
  readonly alarm: ActorAlarmApi;
  /** Full trusted server admin context. */
  readonly admin: ActorAdminContext;
  /** Worker environment variables, secrets, and Cloudflare bindings. */
  readonly env: Record<string, unknown>;
  /** Delegates to DurableObjectState.waitUntil(). */
  waitUntil(promise: Promise<unknown>): void;
}

export type ActorConcurrencyMode = 'serial' | 'concurrent';

/** Definition for an inline keyed stateful actor registered under config.actors. */
export interface ActorDefinition<
  TMemory extends Record<string, unknown> = Record<string, unknown>,
> {
  /**
   * Execution concurrency for this actor instance.
   * - 'serial' (default): onCall and onAlarm run sequentially through a shared instance queue.
   * - 'concurrent': calls and alarms may interleave across await boundaries.
   */
  concurrency?: ActorConcurrencyMode;
  onCall(
    ctx: ActorContext<TMemory>,
    method: string,
    payload: unknown,
  ): Promise<unknown> | unknown;
  onAlarm?(
    ctx: ActorContext<TMemory>,
    info: ActorAlarmInfo,
  ): Promise<void> | void;
}

// ─── Function Definition ───

export type FunctionTriggerType = 'db' | 'http' | 'schedule' | 'auth' | 'storage';

export interface DbTrigger {
  type: 'db';
  /** Table name within the DB block. */
  table: string;
  event: 'insert' | 'update' | 'delete';
}

export interface HttpTrigger {
  type: 'http';
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path?: string;
}

export interface ScheduleTrigger {
  type: 'schedule';
  /** Portable five-field UTC cron; numeric weekdays use 1=Sunday through 7=Saturday. */
  cron: string;
}

export interface AuthTrigger {
  type: 'auth';
  event:
    | 'beforeSignUp'
    | 'afterSignUp'
    | 'beforeSignIn'
    | 'afterSignIn'
    | 'onTokenRefresh'
    | 'beforePasswordReset'
    | 'afterPasswordReset'
    | 'beforeSignOut'
    | 'afterSignOut'
    | 'onDeleteAccount'
    | 'onEmailVerified';
}

export interface StorageTrigger {
  type: 'storage';
  event:
    | 'beforeUpload'
    | 'afterUpload'
    | 'beforeDelete'
    | 'afterDelete'
    | 'beforeDownload'
    | 'onMetadataUpdate';
}

export type FunctionTrigger =
  | DbTrigger
  | HttpTrigger
  | ScheduleTrigger
  | AuthTrigger
  | StorageTrigger;

/** Context object passed to function handlers at runtime. */
export interface FunctionStorageProxy {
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

export interface FunctionServiceKeyContext {
  kid: string;
  tier: 'root' | 'scoped';
  scopes: string[];
}

export type FunctionAuthMode = 'public' | 'user' | 'serviceKey';

export interface FunctionRateLimitConfig {
  requests: number;
  window: string | number;
}

export interface FunctionContext {
  /**
   * Keep background work alive after an HTTP App Function returns. Delegates to
   * the Worker's ExecutionContext.waitUntil().
   */
  waitUntil(promise: Promise<unknown>): void;
  /** The incoming HTTP request (for HTTP-triggered functions). */
  request?: Request;
  /** URL path parameters extracted by the router. */
  params?: Record<string, string>;
  /** Authenticated user info, or null if unauthenticated. */
  auth?: {
    userId?: string;
    id?: string;
    role?: string;
    email?: string;
    isAnonymous?: boolean;
    custom?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  } | null;
  /** Validated Service Key metadata when request passed FlareBase config.serviceKeys validation. */
  serviceKey?: FunctionServiceKeyContext | null;
  /** Environment variables and secrets. */
  env?: Record<string, unknown>;
  /** Admin client surface available in FlareBase runtime. */
  admin?: unknown;
  /** Configured server-side email sender, when an FlareBase email provider is available. */
  email?: {
    /** Whether the configured provider guarantees deduplication for a stable idempotency key. */
    readonly supportsIdempotency: boolean;
    send(options: {
      to: string;
      subject: string;
      html?: string;
      text?: string;
      /** Optional provider request identity. Must be non-empty and at most 256 characters. */
      idempotencyKey?: string;
    }): Promise<{ success: boolean; messageId?: string }>;
  };
  /** Trigger metadata for DB/storage/auth/schedule functions. */
  trigger?: {
    table?: string;
    event?: string;
  };
  /** Event payload for non-HTTP function triggers. */
  data?: unknown;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** Storage trigger file metadata. */
  file?: Record<string, unknown>;
  storage?: FunctionStorageProxy;
  analytics?: unknown;
  pluginConfig?: Record<string, unknown>;
}

export interface FunctionDefinition {
  trigger: FunctionTrigger;
  /**
   * Declarative HTTP access guard:
   * - `'public'` (default): no automatic auth check
   * - `'user'`: requires verified FlareBase user session (`ctx.auth !== null`), returns 401 otherwise
   * - `'serviceKey'`: requires valid `config.serviceKeys` key with `functions:function:<name>:execute` (or root), returns 401/403 otherwise
   */
  auth?: FunctionAuthMode;
  /** Optional per-function rate limit override (bypassed by valid Service Keys). */
  rateLimit?: FunctionRateLimitConfig;
  captcha?: boolean;
  /**
   * Maximum HTTP request-body bytes this function may consume. Defaults to
   * 1 MiB for HTTP functions. Use Storage for large files; raise this only
   * for a route with a deliberately bounded parser.
   */
  maxRequestBodyBytes?: number;
  /**
   * Delegate the Authorization Bearer token entirely to this HTTP function.
   *
   * When enabled, FlareBase does not parse the Bearer token as a user access
   * token and exposes `context.auth` as null. The function must validate the
   * raw token from `context.request` and reject invalid or missing credentials.
   */
  customBearerAuth?: boolean;
  handler: (context: unknown) => Promise<unknown>;
}

/** Increment when the public plugin contract changes incompatibly. */
export const CURRENT_PLUGIN_API_VERSION = 1;

export interface PluginManifest {
  /** Human-readable summary shown in CLI and docs. */
  description?: string;
  /** Canonical docs page for this plugin. */
  docsUrl?: string;
  /** Suggested config object for installation/setup tooling. */
  configTemplate?: Record<string, unknown>;
}

// ─── Plugin Instance (Explicit Import Pattern) ───

/**
 * A plugin instance returned by a plugin factory function.
 *
 * @example
 * ```typescript
 * // In flarebase.config.ts:
 * import { stripePlugin } from '@flarebase/plugin-stripe';
 * export default defineConfig({
 *   plugins: [ stripePlugin({ secretKey: process.env.STRIPE_SECRET_KEY! }) ],
 * });
 * ```
 */
export interface PluginInstance {
  /** Plugin unique name (e.g. '@flarebase/plugin-stripe'). */
  name: string;
  /** Public plugin contract version used for compatibility checks. */
  pluginApiVersion: number;
  /** Plugin release metadata (e.g. '1.0.0'). */
  version?: string;
  /** Manifest metadata used by CLI/docs tooling. */
  manifest?: PluginManifest;
  /** Developer-supplied plugin config (captured by factory closure). */
  config: Record<string, unknown>;
  /** Tables in the primary database, using their declared names. */
  tables?: Record<string, TableConfig>;
  /** Functions in the project's function registry, using their declared names. */
  functions?: Record<string, FunctionDefinition>;
  /** Auth + storage hooks. Event name → handler. */
  hooks?: Partial<
    Record<AuthTrigger['event'] | StorageTrigger['event'], (context: unknown) => Promise<unknown>>
  >;
  /** Optional Admin Dashboard menu contributions merged into config.admin.menu. */
  adminMenu?: AdminMenuItem[];
}

/**
 * Define an inline keyed stateful Actor registered under `config.actors`.
 */
export function defineActor<
  TMemory extends Record<string, unknown> = Record<string, unknown>,
>(definition: ActorDefinition<TMemory>): ActorDefinition<TMemory> {
  return definition;
}

/**
 * Define an App Function.
 *
 * @example
 * // Full definition (DB trigger, schedule, auth hook, or HTTP with explicit trigger)
 * export default defineFunction({
 *   trigger: { type: 'db', table: 'posts', event: 'insert' },
 *   handler: async ({ data, admin }) => { ... },
 * });
 *
 * // Method-export style (HTTP functions — trigger auto-inferred from export name)
 * export const GET = defineFunction(async ({ params, admin }) => { ... });
 * export const POST = defineFunction(async ({ params, auth, admin }) => { ... });
 */
export function defineFunction(definition: FunctionDefinition): FunctionDefinition;
export function defineFunction(
  definition: Omit<FunctionDefinition, 'trigger'> & { trigger?: FunctionTrigger },
): FunctionDefinition;
export function defineFunction(handler: (context: unknown) => Promise<unknown>): FunctionDefinition;
export function defineFunction(
  defOrHandler:
    | FunctionDefinition
    | (Omit<FunctionDefinition, 'trigger'> & { trigger?: FunctionTrigger })
    | ((context: unknown) => Promise<unknown>),
): FunctionDefinition {
  if (typeof defOrHandler === 'function') {
    // Method-export form: trigger filled by CLI registry generator (wrapMethodExport)
    return { trigger: { type: 'http' } as HttpTrigger, handler: defOrHandler };
  }
  if (!defOrHandler.trigger) {
    return { ...defOrHandler, trigger: { type: 'http' } as HttpTrigger };
  }
  return defOrHandler as FunctionDefinition;
}
