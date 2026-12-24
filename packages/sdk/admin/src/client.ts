/**
 * @flarebase/admin — Admin/Server-side FlareBase SDK (Node.js / Edge Functions / Dart Frog)
 *
 * @example External server (url + serviceKey required):
 * import { createAdminClient } from '@flarebase/admin';
 * const admin = createAdminClient('https://my-app.flarebase.example', {
 *   serviceKey: process.env.FLAREBASE_SERVICE_KEY,
 * });
 * const post = await admin.table('posts').insert({ title: 'Hello' });
 *
 * @example App Functions (auto-detects url + serviceKey from env):
 * import { createAdminClient } from '@flarebase/admin';
 * const admin = createAdminClient();
 */

import { FlareBaseError, HttpClient } from '@flarebase/core';
import { TableRef } from '@flarebase/core';
import type { FlareBaseTableMap } from '@flarebase/core';
import { StorageClient } from '@flarebase/core';
import { FunctionsClient } from '@flarebase/core';
import { DefaultDbApi, HttpClientAdapter } from '@flarebase/core';
import { DefaultAdminApi } from './generated/admin-api-core.js';
import { AdminAuthClient } from './admin-auth.js';
import { KvClient } from './kv.js';
import { VectorizeClient } from './vectorize.js';
import { PushClient } from './push.js';
import { AnalyticsClient } from './analytics.js';

// ─── Option types ───

/** Options for createAdminClient() */
export interface JuneAdminClientOptions<Schema extends FlareBaseTableMap = FlareBaseTableMap> {
  /**
   * Service Key for admin operations.
   * Optional when called with no args from App Functions — falls back to FLAREBASE_SERVICE_KEY env var.
   */
  serviceKey?: string;
  /** Schema map from typegen (for example `FlareBaseTables`) used for table inference. */
  schema?: Schema;
  /** Optional default deadline for JSON API requests. Undefined is unbounded. */
  requestTimeoutMs?: number;
}

// ─── Admin SDK ───

/**
 * Admin-side FlareBase SDK.
 * Exposes: auth, db, storage, kv, vector, broadcast, destroy.
 * Does NOT expose: auth, database-live, presence, channel (client-only).
 *
 * @example
 * const posts = await admin.table('posts').getList();
 */
export class AdminFlareBase<Schema extends FlareBaseTableMap = FlareBaseTableMap> {
  /** Admin user management. */
  readonly auth: AdminAuthClient;
  readonly storage: StorageClient;
  readonly push: PushClient;
  readonly analytics: AnalyticsClient;
  readonly functions: FunctionsClient;

  private httpClient: HttpClient;
  private baseUrl: string;
  private core: DefaultDbApi;
  private adminCore: DefaultAdminApi;

  constructor(url: string, options: JuneAdminClientOptions<Schema>) {
    this.baseUrl = url.replace(/\/$/, '');
    this.httpClient = new HttpClient({
      baseUrl: this.baseUrl,
      serviceKey: options.serviceKey,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    const adapter = new HttpClientAdapter(this.httpClient);
    this.core = new DefaultDbApi(adapter);
    this.adminCore = new DefaultAdminApi(adapter);
    const hasServiceKey = Boolean(options.serviceKey?.trim());
    const authClient = new AdminAuthClient(this.httpClient, hasServiceKey);
    this.auth = authClient;
    this.storage = new StorageClient(this.httpClient, this.core);
    this.push = new PushClient(this.httpClient);
    this.analytics = new AnalyticsClient(this.httpClient);
    this.functions = new FunctionsClient(this.httpClient);
  }

  /** Open a configured table in the primary database. */
  table<Name extends Extract<keyof Schema, string>>(name: Name): TableRef<Schema[Name]>;
  table<T = Record<string, unknown>>(name: string): TableRef<T>;
  table<T = Record<string, unknown>>(name: string): TableRef<T> {
    return new TableRef<T>(this.core, name);
  }

  /**
   * Broadcast a message to a database-live channel from the server.
   */
  async broadcast(channel: string, event: string, payload?: Record<string, unknown>): Promise<void> {
    await this.adminCore.databaseLiveBroadcast({ channel, event, payload });
  }

  kv(namespace: string): KvClient {
    return new KvClient(this.httpClient, namespace);
  }

  vector(index: string): VectorizeClient {
    return new VectorizeClient(this.httpClient, index);
  }

  destroy(): void {}
}

// ─── Factory ───

/**
 * Create an admin-side FlareBase SDK instance.
 */
export function createAdminClient<Schema extends FlareBaseTableMap = FlareBaseTableMap>(
  url?: string,
  options?: JuneAdminClientOptions<Schema>,
): AdminFlareBase<Schema>;
export function createAdminClient<Schema extends FlareBaseTableMap = FlareBaseTableMap>(
  url?: string,
  options?: JuneAdminClientOptions<Schema>,
): AdminFlareBase<Schema> {
  const getEnv = (key: string): string | undefined => {
    const processValue = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[key];
    if (typeof processValue === 'string' && processValue.length > 0) {
      return processValue;
    }
    if (typeof globalThis === 'undefined') return undefined;
    const globalValue = (globalThis as Record<string, unknown>)[key];
    return typeof globalValue === 'string' ? globalValue : undefined;
  };

  const resolvedUrl = (url ?? getEnv('FLAREBASE_URL'))?.trim();
  if (!resolvedUrl) {
    throw new FlareBaseError(
      0,
      '[FlareBase] createAdminClient(): missing FlareBase URL. Pass a URL argument or set the FLAREBASE_URL environment variable.',
      undefined,
      'invalid-url',
    );
  }
  const resolvedServiceKey = (options?.serviceKey ?? getEnv('FLAREBASE_SERVICE_KEY'))?.trim() ?? '';

  if (!resolvedServiceKey) {
    console.warn(
      '[FlareBase] createAdminClient(): no serviceKey provided and FLAREBASE_SERVICE_KEY env var not set. ' +
      'Admin operations (auth, sql, broadcast) will fail.',
    );
  }

  return new AdminFlareBase<Schema>(resolvedUrl, {
    ...options,
    serviceKey: resolvedServiceKey,
  });
}
