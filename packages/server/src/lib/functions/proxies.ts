import type { WorkerBackground } from '../cloudflare/runtime-types.js';
import type { FlareBaseConfig, FunctionKvProxy } from '@flarebase/shared';
import { resolveAuthDb } from '../auth-db.js';
import type { Env } from '../../types.js';
import { hasStorageBody, type ObjectStorage, type StorageListOptions, type StoragePutOptions } from '../cloudflare/r2-types.js';
import { getInternalKv, getNamedKv, getPushSender, getVectorIndex, requireInternalKv } from '../worker-bindings.js';
import { getPushLogs, redactPushToken, storePushLog, type PushLogEntry } from '../push-token.js';
import type { PushPayload } from '../cloudflare/push-types.js';
import { FCM_SEND_CONCURRENCY, mapSettledWithConcurrency } from '../concurrency.js';
import type { VectorQueryOptions, VectorRecord } from '../cloudflare/vector-types.js';
import { parseConfig } from '../runtime-config.js';
import type { FunctionPushProxy, FunctionStorageProxy, FunctionVectorizeProxy } from './types.js';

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
      const { createSignedToken } = await import('../../routes/storage/signed-tokens.js');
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
      const { createSignedUploadToken } = await import('../../routes/storage/signed-tokens.js');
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

