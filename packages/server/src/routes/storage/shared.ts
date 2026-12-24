import { requireInternalKv } from '../../lib/worker-bindings.js';
import type { WorkerBackground } from '../../lib/cloudflare/runtime-types.js';
import type { Context } from 'hono';
import { type HonoEnv } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import { type StorageMetadata, type StorageObject, type ObjectStorage } from '../../lib/cloudflare/r2-types.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { resolveRootServiceKey, validateKey, type ConstraintContext } from '../../lib/service-key.js';
import { FlareBaseError } from '@flarebase/shared';
import { hookRejectedError } from '../../lib/errors.js';
import { getTrustedClientIp } from '../../lib/client-ip.js';
import type { StorageBucketConfig, StorageHooks, StorageHookCtx, AuthContext, R2FileMeta, WriteFileMeta, StorageTrigger } from '@flarebase/shared';
import { getFunctionsByTrigger, buildFunctionContext, buildFunctionPushProxy } from '../../lib/functions.js';
import { applyStorageContentSecurityHeaders } from '../../lib/storage-content-security.js';
import { INTERNAL_STORAGE_NAMESPACE } from '../../lib/signed-upload-grants.js';
import { type SignedTokenClaims } from './signed-tokens.js';

export type TrackedMultipartPart = {
  partNumber: number;
  etag: string;
  size?: number;
};

export type ParsedDownloadRange =
  | { kind: 'full' }
  | { kind: 'partial'; offset: number; end: number; length: number }
  | { kind: 'unsatisfiable' };

// ─── Plugin Storage Hook Execution (metadata only, non-blocking) ───

/**
 * Execute plugin-registered storage hooks (fire-and-forget via waitUntil).
 * Storage hooks receive file metadata only — NO file content (Worker 128MB memory limit).
 * NOTE: presigned URL direct uploads bypass the server and do NOT trigger these hooks.
 */
export function executeStorageHooks(
  event: StorageTrigger['event'],
  fileMeta: R2FileMeta & { bucket: string },
  auth: AuthContext | null,
  executionCtx: WorkerBackground,
  env: Env,
  workerUrl?: string,
): void {
  const hooks = getFunctionsByTrigger('storage', { type: 'storage', event } as StorageTrigger);
  if (hooks.length === 0) return;

  const serviceKey = resolveRootServiceKey(parseConfig(env), env);
  const adminCtx = buildStorageHookAdminContext(env, executionCtx, workerUrl, serviceKey);

  for (const { name, definition } of hooks) {
    executionCtx.waitUntil(
      definition.handler({
        file: fileMeta,
        auth: auth ? { id: auth.id, email: auth.email } : null,
        admin: adminCtx,
      }).catch((err: unknown) => {
        console.error(`[FlareBase] Storage hook '${name}' (${event}) failed:`, err);
      }),
    );
  }
}

export function normalizeStorageHookError(
  error: unknown,
  event: 'beforeUpload' | 'beforeDelete' | 'beforeDownload',
): FlareBaseError {
  const fallbackByEvent = {
    beforeUpload: 'Upload rejected by beforeUpload hook.',
    beforeDelete: 'Delete rejected by beforeDelete hook.',
    beforeDownload: 'Download rejected by beforeDownload hook.',
  } as const;

  return hookRejectedError(error, fallbackByEvent[event], event);
}

/**
 * Execute plugin-registered blocking storage hooks (beforeUpload, beforeDelete, beforeDownload).
 * Blocking hooks can throw to reject the operation. 5s timeout per hook.
 * beforeUpload hooks may return Record<string, string> to merge custom metadata.
 */
export async function executeBlockingStorageHooks(
  event: 'beforeUpload' | 'beforeDelete' | 'beforeDownload',
  fileMeta: (R2FileMeta | WriteFileMeta) & { bucket: string },
  auth: AuthContext | null,
  env: Env,
  workerUrl?: string,
): Promise<Record<string, string> | void> {
  const hooks = getFunctionsByTrigger('storage', { type: 'storage', event } as unknown as StorageTrigger);
  if (hooks.length === 0) return;

  const HOOK_TIMEOUT_MS = 5000;
  const serviceKey = resolveRootServiceKey(parseConfig(env), env);
  const adminCtx = buildStorageHookAdminContext(env, undefined, workerUrl, serviceKey);
  const mergedMeta: Record<string, string> = {};

  for (const { name, definition } of hooks) {
    const hookCtx = {
      file: fileMeta,
      auth: auth ? { id: auth.id, email: auth.email } : null,
      admin: adminCtx,
    };

    let result: unknown;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      result = await Promise.race([
        definition.handler(hookCtx),
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`Storage hook '${name}' (${event}) timed out (5s)`)),
            HOOK_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      throw normalizeStorageHookError(error, event);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }

    if (result && typeof result === 'object' && event === 'beforeUpload') {
      Object.assign(mergedMeta, result as Record<string, string>);
    }
  }

  return Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined;
}

export function buildStorageHookAdminContext(
  env: Env,
  executionCtx?: WorkerBackground,
  workerUrl?: string,
  serviceKey?: string,
) {
  return buildFunctionContext({
    request: new Request('http://internal/storage-hook'),
    auth: null,
    config: parseConfig(env),
    env,
    executionCtx,
    workerUrl,
    serviceKey,
  }).admin;
}

// ─── Helpers ───


/** Normalize a raw storage rule value to a callable. */
export function normalizeStorageRule(
  rule: ((auth: AuthContext | null, file: R2FileMeta | WriteFileMeta) => boolean) | boolean | string | undefined,
): ((auth: AuthContext | null, resource: R2FileMeta | WriteFileMeta | null) => boolean) | null {
  if (rule === undefined || rule === null) return null;
  if (typeof rule === 'boolean') return () => rule;
  if (typeof rule === 'function') {
    const fn = rule;
    return (auth, resource) => fn(auth, (resource ?? {}) as R2FileMeta | WriteFileMeta);
  }
  if (typeof rule === 'string') {
    return (auth, resource) => evalStorageStringRule(rule, auth, resource);
  }
  return null;
}

/** Simple string rule evaluator for storage rules from JSON config. */
export function evalStorageStringRule(
  expr: string,
  auth: AuthContext | null,
  resource: R2FileMeta | WriteFileMeta | null,
): boolean {
  const e = expr.trim().replace(/\s+/g, ' ');
  if (e === 'true') return true;
  if (e === 'false') return false;
  if (e === 'auth != null' || e === 'auth !== null') return auth !== null;
  if (e === 'auth == null' || e === 'auth === null') return auth === null;
  // auth.id == resource.X
  const authIdEqResource = /^auth\.id ===? resource\.(\w+)$/.exec(e);
  if (authIdEqResource) {
    const field = authIdEqResource[1];
    return auth !== null && resource !== null && resource !== undefined
      && auth.id === (resource as unknown as Record<string, unknown>)[field];
  }
  // Default: deny (fail-closed for unknown/unsupported expressions)
  console.warn(`[Storage] Unrecognized string rule expression: "${expr}" — denied (fail-closed).`);
  return false;
}

/** Evaluate a storage access rule (function, boolean, or string — §3/§5). */
export function checkStorageRule(
  rule: ((auth: AuthContext | null, file: R2FileMeta | WriteFileMeta) => boolean) | boolean | string | undefined,
  auth: AuthContext | null,
  resource: R2FileMeta | WriteFileMeta | null,
  action: string,
  bucketName: string,
  release?: boolean,
): void {
  const ruleFn = normalizeStorageRule(rule);
  // Default deny — bypassed when release is false
  if (ruleFn === null) {
    if (!release) return; // release: false → allow without rules
    throw new FlareBaseError(403, `Access denied. No '${action}' rule defined for bucket '${bucketName}'.`, undefined, 'access-denied');
  }
  try {
    const result = ruleFn(auth, resource);
    if (!result) throw new FlareBaseError(403, 'Access denied by storage access rules.', undefined, 'access-denied');
  } catch (e) {
    if (e instanceof FlareBaseError) throw e;
    throw new FlareBaseError(403, 'Access denied by storage access rules.', undefined, 'access-denied');
  }
}

/** Get bucket config, throw if bucket not configured. Returns release flag for rule evaluation. */
export function getBucketConfig(env: Env, bucketName: string): { bucketConfig: StorageBucketConfig; release: boolean } {
  if (bucketName === INTERNAL_STORAGE_NAMESPACE) {
    throw new FlareBaseError(404, `Storage bucket '${bucketName}' is reserved for internal runtime state.`, undefined, 'not-found');
  }
  const config = parseConfig(env);
  const buckets = config.storage?.buckets;
  const bucketConfig = buckets && Object.hasOwn(buckets, bucketName) ? buckets[bucketName] : undefined;
  if (!bucketConfig) {
    throw new FlareBaseError(404, `Storage bucket '${bucketName}' is not configured.`, undefined, 'not-found');
  }
  return { bucketConfig, release: config.release ?? false };
}

/** Check Service Key bypass for storage requests. */
export function checkServiceKey(env: Env, header: string | undefined, scope: string, req?: { header: (name: string) => string | undefined }): boolean {
  const config = parseConfig(env);
  const constraintCtx: ConstraintContext = {
    env: env.ENVIRONMENT,
  };
  if (req) {
    constraintCtx.ip = getTrustedClientIp(env, req);
  }
  const { result } = validateKey(header, scope, config, env, undefined, constraintCtx);
  if (result === 'valid') return true;
  if (header !== undefined || result === 'invalid') {
    throw new FlareBaseError(401, `Invalid X-FlareBase-Service-Key for storage scope '${scope}'.`, undefined, 'unauthenticated');
  }
  return false; // 'missing' → continue to normal rules
}

export function requestContentLength(c: Context<HonoEnv>): number | null {
  const header = c.req.header('content-length');
  if (!header) return null;
  const normalized = header.trim();
  if (!/^\d+$/.test(normalized)) return null;
  const size = Number(normalized);
  return Number.isSafeInteger(size) ? size : null;
}

export function parseCustomMetadataRecord(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FlareBaseError(400, 'customMetadata must be a plain object mapping string keys to string values.', undefined, 'validation-failed');
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      throw new FlareBaseError(400, `customMetadata value for '${k}' must be a string.`, undefined, 'validation-failed');
    }
    if (k === 'uploadedBy') continue;
    result[k] = v;
  }
  return result;
}

/** Build KV key for multipart part tracking (M17). */
export function partTrackingKey(bucket: string, key: string, uploadId: string): string {
  return `upload:${encodeURIComponent(bucket)}:${encodeURIComponent(key)}:${encodeURIComponent(uploadId)}:parts`;
}

export function partTrackingPartKey(bucket: string, key: string, uploadId: string, partNumber: number): string {
  return `${partTrackingKey(bucket, key, uploadId)}:${partNumber}`;
}

export async function loadTrackedMultipartParts(
  env: Env,
  bucket: string,
  key: string,
  uploadId: string,
): Promise<TrackedMultipartPart[]> {
  const kv = requireInternalKv(env);
  const baseKey = partTrackingKey(bucket, key, uploadId);
  const byPart = new Map<number, TrackedMultipartPart>();

  if (typeof kv.getJson === 'function') {
    const legacy = await kv.getJson(baseKey) as TrackedMultipartPart[] | null;
    if (Array.isArray(legacy)) {
      for (const item of legacy) {
        if (item && typeof item.partNumber === 'number') {
          byPart.set(item.partNumber, item);
        }
      }
    }
  }

  if (typeof kv.list === 'function' && typeof kv.getJson === 'function') {
    const prefix = `${baseKey}:`;
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const listed = await kv.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      const keys = Array.isArray(listed.keys) ? listed.keys : [];
      const loaded = await Promise.all(
        keys.map((partKvKey) => kv.getJson(partKvKey) as Promise<TrackedMultipartPart | null>),
      );
      for (const item of loaded) {
        if (item && typeof item.partNumber === 'number') {
          byPart.set(item.partNumber, item);
        }
      }
      if (!listed.cursor || keys.length === 0) break;
      cursor = listed.cursor;
    }
  }

  return Array.from(byPart.values()).sort((a, b) => a.partNumber - b.partNumber);
}

export async function deleteTrackedMultipartParts(
  env: Env,
  bucket: string,
  key: string,
  uploadId: string,
): Promise<void> {
  const kv = requireInternalKv(env);
  const baseKey = partTrackingKey(bucket, key, uploadId);
  await kv.delete(baseKey).catch(() => { /* best effort */ });

  if (typeof kv.list === 'function') {
    const prefix = `${baseKey}:`;
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const listed = await kv.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) }).catch(() => null);
      if (!listed) break;
      const keys = Array.isArray(listed.keys) ? listed.keys : [];
      if (keys.length > 0) {
        await Promise.all(keys.map((partKvKey) => kv.delete(partKvKey).catch(() => { /* best effort */ })));
      }
      if (!listed.cursor || keys.length === 0) break;
      cursor = listed.cursor;
    }
  }
}

export async function assertSignedMultipartSizeWithinLimit(
  c: Context<HonoEnv>,
  bucketName: string,
  key: string,
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>,
  maxBytes: number,
) {
  const existing = await loadTrackedMultipartParts(c.env, bucketName, key, uploadId);
  const tracked = new Map(
    existing.map((part) => [`${part.partNumber}:${part.etag}`, part] as const),
  );
  let total = 0;
  for (const part of parts) {
    const trackedPart = tracked.get(`${part.partNumber}:${part.etag}`);
    if (!trackedPart || typeof trackedPart.size !== 'number' || !Number.isFinite(trackedPart.size)) {
      throw new FlareBaseError(400, 'Signed multipart upload is missing tracked part size metadata.', undefined, 'validation-failed');
    }
    total += trackedPart.size;
    if (total > maxBytes) {
      throw new FlareBaseError(413, `Signed upload exceeds maxFileSize of ${maxBytes} bytes.`, undefined, 'payload-too-large');
    }
  }
}


/** Build R2 object key with bucket prefix. */
export function r2Key(bucket: string, key: string): string {
  return `${bucket}/${key}`;
}

/**
 * Validate storage key for security issues.
 * Rejects path traversal, null bytes, and overly long keys.
 */
export function validateStorageKey(key: string): void {
  if (!key || !key.trim()) {
    throw new FlareBaseError(400, 'Storage key must not be empty.', undefined, 'validation-failed');
  }
  if (key.length > 1024) {
    throw new FlareBaseError(400, 'Storage key must not exceed 1024 characters.', undefined, 'validation-failed');
  }
  if (key.includes('\0')) {
    throw new FlareBaseError(400, 'Storage key must not contain null bytes.', undefined, 'validation-failed');
  }
  // Check for path traversal: ".." as a standalone segment
  if (/(^|\/)\.\.(\/|$)/.test(key)) {
    throw new FlareBaseError(400, 'Storage key must not contain path traversal sequences (..).', undefined, 'validation-failed');
  }
}

/** Part tracking TTL — 7 days, synced with R2 auto-abort (M17). */
export const PART_TRACKING_TTL = 7 * 24 * 60 * 60; // 604800 seconds

/** Build file metadata from R2 object. */
export function buildMetadata(obj: StorageMetadata): R2FileMeta {
  return {
    key: obj.key.split('/').slice(1).join('/'), // remove bucket prefix
    size: obj.size,
    contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
    etag: obj.etag,
    uploadedAt: obj.uploadedAt?.toISOString(),
    uploadedBy: obj.customMetadata?.uploadedBy || null,
    customMetadata: obj.customMetadata || {},
  } as R2FileMeta;
}

export function parseDownloadRange(header: string | undefined, size: number): ParsedDownloadRange {
  if (!header) return { kind: 'full' };
  const match = header.trim().match(/^bytes=(.+)$/i);
  if (!match) return { kind: 'full' };
  const range = match[1]?.trim() ?? '';
  if (!range || range.includes(',')) return { kind: 'unsatisfiable' };

  const [rawStart, rawEnd] = range.split('-', 2);
  if (rawStart === undefined || rawEnd === undefined) return { kind: 'unsatisfiable' };

  let offset: number;
  let end: number;

  if (rawStart === '') {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0 || size <= 0) {
      return { kind: 'unsatisfiable' };
    }
    offset = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    const start = Number(rawStart);
    const requestedEnd = rawEnd === '' ? size - 1 : Number(rawEnd);
    if (
      !Number.isSafeInteger(start)
      || !Number.isSafeInteger(requestedEnd)
      || start < 0
      || requestedEnd < start
      || start >= size
    ) {
      return { kind: 'unsatisfiable' };
    }
    offset = start;
    end = Math.min(requestedEnd, size - 1);
  }

  return { kind: 'partial', offset, end, length: end - offset + 1 };
}

export function createDownloadHeaders(meta: R2FileMeta, signedClaims?: SignedTokenClaims | null): Headers {
  const headers = new Headers();
  applyStorageContentSecurityHeaders(headers, meta.key, meta.contentType);
  if (meta.etag) {
    headers.set('ETag', meta.etag);
  }
  headers.set('Accept-Ranges', 'bytes');
  if (meta.uploadedAt) {
    const uploadedAt = new Date(meta.uploadedAt);
    if (!Number.isNaN(uploadedAt.getTime())) {
      headers.set('Last-Modified', uploadedAt.toUTCString());
    }
  }
  if (signedClaims) {
    const maxAge = Math.max(0, Math.floor((signedClaims.expiresAt - Date.now()) / 1000));
    if (maxAge > 0) {
      headers.set('Cache-Control', `private, max-age=${Math.min(maxAge, 3600)}`);
    }
  }
  return headers;
}

const STORAGE_OFFSET_CURSOR_PREFIX = 'offset:';

export function parseStorageListInteger(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new FlareBaseError(400, `Invalid ${name}: must be a non-negative integer.`, undefined, 'validation-failed');
  }
  return parsed;
}

const MAX_STORAGE_LIST_OFFSET = 10_000;
const MAX_STORAGE_LIST_ITERATIONS = 100;

export async function listStorageObjects(
  storage: ObjectStorage,
  options: { prefix: string; limit: number; cursor?: string; offset?: number },
): Promise<{ objects: StorageMetadata[]; truncated: boolean; cursor: string | null }> {
  const limit = Math.min(Math.max(options.limit, 1), 1000);
  const rawCursor = options.cursor;
  const usesOffsetCursor = !!rawCursor && rawCursor.startsWith(STORAGE_OFFSET_CURSOR_PREFIX);

  if (!usesOffsetCursor && (options.offset ?? 0) === 0) {
    const listed = await storage.list({
      prefix: options.prefix,
      cursor: rawCursor,
      limit,
    });
    return {
      objects: listed.objects,
      truncated: listed.truncated,
      cursor: listed.truncated ? listed.cursor : null,
    };
  }

  const baseOffset = usesOffsetCursor
    ? parseStorageListInteger(rawCursor!.slice(STORAGE_OFFSET_CURSOR_PREFIX.length), 'storage cursor offset', 0)
    : (options.offset ?? 0);
  if (baseOffset > MAX_STORAGE_LIST_OFFSET) {
    throw new FlareBaseError(
      400,
      `Pagination offset must not exceed ${MAX_STORAGE_LIST_OFFSET}.`,
      undefined,
      'validation-failed',
    );
  }
  let remainingOffset = baseOffset;
  const collected: StorageMetadata[] = [];
  let cursor: string | undefined;
  const targetCount = limit + 1;
  let iterations = 0;

  while (collected.length < targetCount) {
    if (++iterations > MAX_STORAGE_LIST_ITERATIONS) {
      throw new FlareBaseError(
        400,
        'Pagination offset exceeded maximum scan limit.',
        undefined,
        'validation-failed',
      );
    }
    const pageLimit = Math.min(1000, Math.max(1, remainingOffset + (targetCount - collected.length)));
    const listed = await storage.list({
      prefix: options.prefix,
      cursor,
      limit: pageLimit,
    });

    if (remainingOffset >= listed.objects.length) {
      remainingOffset -= listed.objects.length;
    } else {
      collected.push(...listed.objects.slice(remainingOffset));
      remainingOffset = 0;
    }

    if (!listed.truncated) {
      const hasMore = collected.length > limit;
      return {
        objects: collected.slice(0, limit),
        truncated: hasMore,
        cursor: hasMore ? `${STORAGE_OFFSET_CURSOR_PREFIX}${baseOffset + limit}` : null,
      };
    }

    cursor = listed.cursor;
  }

  return {
    objects: collected.slice(0, limit),
    truncated: true,
    cursor: `${STORAGE_OFFSET_CURSOR_PREFIX}${baseOffset + limit}`,
  };
}

/**
 * Local R2 emulation can transiently miss freshly uploaded objects on `head()`
 * even though `get()` succeeds immediately. Fall back to `get()` so metadata,
 * exists, and delete stay consistent with download semantics.
 */
export async function getStoredObject(
  storage: ObjectStorage,
  fullKey: string,
): Promise<StorageMetadata | StorageObject | null> {
  const headed = await storage.head(fullKey);
  if (headed) {
    return headed;
  }

  return storage.get(fullKey);
}

export function decodeStorageKey(rawKey: string): string {
  try {
    return rawKey
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
  } catch {
    throw new FlareBaseError(400, 'Malformed percent-encoding in storage key.', undefined, 'validation-failed');
  }
}

export function getCatchAllTail(c: Context<HonoEnv>, bucketName: string): string | null {
  const marker = `/api/storage/${bucketName}/`;
  if (!c.req.path.startsWith(marker)) {
    return null;
  }

  return c.req.path.slice(marker.length);
}

export function resolveStorageKey(
  c: Context<HonoEnv>,
  bucketName: string,
  options?: { suffix?: string },
): string {
  const key = resolveStorageKeyRaw(c, bucketName, options);
  // Every caller of resolveStorageKey targets a single object (download, delete,
  // HEAD, metadata get/update), so an empty key or a path-traversal segment is
  // always invalid here. Validating centrally closes the gap where the read/
  // delete/HEAD/metadata paths reached R2 without the checks the upload and
  // signed-URL paths already run.
  validateStorageKey(key);
  return key;
}

export function resolveStorageKeyRaw(
  c: Context<HonoEnv>,
  bucketName: string,
  options?: { suffix?: string },
): string {
  const directKey = c.req.param('key');
  if (directKey) {
    return directKey;
  }

  const tail = getCatchAllTail(c, bucketName);
  if (!tail) {
    return '';
  }

  const trimmedTail = options?.suffix && tail.endsWith(options.suffix)
    ? tail.slice(0, -options.suffix.length)
    : tail;

  return decodeStorageKey(trimmedTail);
}

// ─── Storage Hook Helpers ───

/** Get storage hooks for a bucket from config. */
export function getStorageHooks(env: Env, bucketName: string): StorageHooks | undefined {
  const config = parseConfig(env);
  return config.storage?.buckets?.[bucketName]?.handlers?.hooks;
}

/** Build StorageHookCtx for Worker context. */
export function buildStorageHookCtx(
  env: Env,
  executionCtx: WorkerBackground,
  workerUrl?: string,
): StorageHookCtx {
  const serviceKey = resolveRootServiceKey(parseConfig(env), env);
  const push = buildFunctionPushProxy(workerUrl, serviceKey, env, executionCtx);

  return {
    waitUntil: (p: Promise<unknown>) => executionCtx.waitUntil(p),
    push: {
      async send(userId: string, payload: { title?: string; body: string }): Promise<void> {
        await push.send(userId, payload).catch((error) => {
          console.warn('[FlareBase] storage hook push.send failed:', error);
        });
      },
    },
  };
}

