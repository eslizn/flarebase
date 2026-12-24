import type { WorkerBackground } from '../cloudflare/runtime-types.js';
import type {
  AdminAuthContext,
  FlareBaseConfig,
  FunctionActorProxy,
  FunctionActorStub,
  FunctionKvProxy,
  FunctionSqlProxy,
  UpsertExternalIdentityInput,
} from '@flarebase/shared';
import type { AuthDb } from '../auth-db.js';
import type { Env } from '../../types.js';
import type { WorkerKv } from '../cloudflare/binding-types.js';
import type { TableRef } from '@flarebase/core';

export type InternalSearchRelatedTableRef<T = Record<string, unknown>> = TableRef<T> & {
  searchRelated(input: unknown): Promise<unknown>;
};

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

export interface DbTriggerBatchItem {
  table: string;
  event: 'insert' | 'update' | 'delete';
  data: { before?: Record<string, unknown>; after?: Record<string, unknown> };
}
