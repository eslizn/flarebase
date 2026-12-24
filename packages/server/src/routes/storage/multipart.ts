import { requireInternalKv, requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { type StorageMultipartUpload } from '../../lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { FlareBaseError } from '@flarebase/shared';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import type { AuthContext, WriteFileMeta } from '@flarebase/shared';
import { getWorkerUrl } from '../../lib/functions.js';
import { normalizeStorageContentType } from '../../lib/storage-content-security.js';
import {
  bindSignedMultipartUploadGrant,
  claimSignedMultipartUploadGrant,
  reserveSignedMultipartUploadBytes,
  terminateSignedMultipartUploadGrant,
} from '../../lib/signed-upload-grants.js';
import { verifySignedUploadQuery } from './signed-tokens.js';
import {
  type TrackedMultipartPart,
  executeStorageHooks,
  normalizeStorageHookError,
  executeBlockingStorageHooks,
  checkStorageRule,
  getBucketConfig,
  checkServiceKey,
  requestContentLength,
  parseCustomMetadataRecord,
  partTrackingPartKey,
  loadTrackedMultipartParts,
  deleteTrackedMultipartParts,
  assertSignedMultipartSizeWithinLimit,
  r2Key,
  validateStorageKey,
  PART_TRACKING_TTL,
  buildMetadata,
  getStorageHooks,
  buildStorageHookCtx,
} from './shared.js';

export function registerStorageMultipartResumeRoute(storage: RelaxedInstance<HonoEnv>): void {
  // ─── Multipart Upload Resume (M17) ───
  // Must come before the /:key{.+} catch-all to avoid route shadowing

  const getUploadParts = createRoute({
    operationId: 'getUploadParts',
    method: 'get',
    path: '/{bucket}/uploads/{uploadId}/parts',
    tags: ['client'],
    summary: 'Get uploaded parts',
    request: {
      params: z.object({ bucket: z.string(), uploadId: z.string() }),
      query: z.object({
        key: z.string(),
        token: z.string().optional().openapi({ description: 'Optional signed upload token for write-rule-bypassing upload grants.' }),
      }),
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(getUploadParts, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const uploadId = c.req.param('uploadId')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);
    const key = c.req.query('key');

    if (!key) {
      throw new FlareBaseError(400, 'Missing required query param: key.', undefined, 'validation-failed');
    }
    validateStorageKey(key);

    // Security: check write rule (resume upload = write operation)
    const signedClaims = await verifySignedUploadQuery(c, bucketName, key, uploadId);
    const serviceKeyBypass = signedClaims
      ? false
      : checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);
    if (!signedClaims && !serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(bucketConfig.access?.write, auth, null, 'write', bucketName, release);
    }

    const parts = await loadTrackedMultipartParts(c.env, bucketName, key, uploadId);

    return c.json({
      uploadId,
      key,
      parts,
    });
  });
}

export function registerStorageMultipartRoutes(storage: RelaxedInstance<HonoEnv>): void {
  // ─── Multipart Upload (7.3) ───

  const createMultipartUpload = createRoute({
    operationId: 'createMultipartUpload',
    method: 'post',
    path: '/{bucket}/multipart/create',
    tags: ['client'],
    summary: 'Start multipart upload',
    request: {
      params: z.object({ bucket: z.string() }),
      query: z.object({
        key: z.string().optional().openapi({ description: 'Optional signed upload key echoed from a signed upload URL.' }),
        token: z.string().optional().openapi({ description: 'Optional signed upload token for write-rule-bypassing upload grants.' }),
      }),
      body: { content: { 'application/json': { schema: z.object({ key: z.string(), contentType: z.string().optional(), customMetadata: z.record(z.string(), z.string()).optional() }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(createMultipartUpload, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const body = await c.req.json<{ key: string; contentType?: string; customMetadata?: Record<string, string> }>();
    if (!body.key) {
      throw new FlareBaseError(400, 'Missing required field: key.', undefined, 'validation-failed');
    }
    validateStorageKey(body.key);

    const auth = c.get('auth') as AuthContext | null;
    const contentType = normalizeStorageContentType(body.contentType);
    const customMetadata = parseCustomMetadataRecord(body.customMetadata);
    if (auth?.id) {
      customMetadata.uploadedBy = auth.id as string;
    }

    // Security: check signed upload token or write rule
    const signedClaims = await verifySignedUploadQuery(c, bucketName, body.key);
    const serviceKeyBypass = signedClaims
      ? false
      : checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);
    if (!signedClaims && !serviceKeyBypass) {
      checkStorageRule(
        bucketConfig.access?.write,
        auth,
        { key: body.key, size: 0, contentType },
        'write',
        bucketName,
        release,
      );
    }

    // Plugin blocking storage hooks (beforeUpload)
    const writeFileMeta: WriteFileMeta = { key: body.key, size: 0, contentType };
    const pluginMeta = await executeBlockingStorageHooks(
      'beforeUpload',
      { ...writeFileMeta, bucket: bucketName },
      auth,
      c.env,
      getWorkerUrl(c.req.url, c.env),
    );
    if (pluginMeta) Object.assign(customMetadata, pluginMeta);

    // beforeUpload hook — blocking, can inject custom metadata or reject
    const hooks = getStorageHooks(c.env, bucketName);
    if (hooks?.beforeUpload) {
      const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
      let extraMeta: Record<string, string> | void;
      try {
        extraMeta = await hooks.beforeUpload(auth, writeFileMeta, hookCtx);
      } catch (error) {
        throw normalizeStorageHookError(error, 'beforeUpload');
      }
      if (extraMeta && typeof extraMeta === 'object') {
        Object.assign(customMetadata, extraMeta);
      }
    }

    const fullKey = r2Key(bucketName, body.key);
    const grantClaim = signedClaims
      ? await claimSignedMultipartUploadGrant(getObjectStorage(c.env), signedClaims)
      : null;
    let multipartUpload: StorageMultipartUpload;
    try {
      multipartUpload = await getObjectStorage(c.env).createMultipartUpload(fullKey, {
        httpMetadata: { contentType },
        customMetadata,
      });
    } catch (error) {
      if (signedClaims && grantClaim) {
        // The existing creating marker already blocks replay if this best-effort
        // terminal CAS fails, so never release an ambiguous create for retry.
        await terminateSignedMultipartUploadGrant(getObjectStorage(c.env), signedClaims, grantClaim).catch(() => {});
      }
      throw error;
    }

    if (signedClaims && grantClaim) {
      try {
        await bindSignedMultipartUploadGrant(
          getObjectStorage(c.env),
          signedClaims,
          grantClaim,
          multipartUpload.uploadId,
        );
      } catch (error) {
        await multipartUpload.abort().catch(() => { /* R2 auto-aborts abandoned sessions. */ });
        await terminateSignedMultipartUploadGrant(getObjectStorage(c.env), signedClaims, grantClaim).catch(() => {});
        throw error;
      }
    }

    return c.json({
      uploadId: multipartUpload.uploadId,
      key: body.key,
    });
  });

  const uploadPart = createRoute({
    operationId: 'uploadPart',
    method: 'post',
    path: '/{bucket}/multipart/upload-part',
    tags: ['client'],
    summary: 'Upload a part',
    request: {
      params: z.object({ bucket: z.string() }),
      query: z.object({
        uploadId: z.string(),
        partNumber: z.string(),
        key: z.string(),
        token: z.string().optional().openapi({ description: 'Optional signed upload token for write-rule-bypassing upload grants.' }),
      }),
      body: { content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
      413: { description: 'Payload too large', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(uploadPart, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const uploadId = c.req.query('uploadId');
    const rawPartNumber = c.req.query('partNumber');
    const partNumber = rawPartNumber && /^\d+$/.test(rawPartNumber)
      ? Number(rawPartNumber)
      : 0;
    const key = c.req.query('key');

    if (!uploadId || !rawPartNumber || !key) {
      throw new FlareBaseError(400, 'Missing required query params: uploadId, partNumber, key.', undefined, 'validation-failed');
    }
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      throw new FlareBaseError(400, 'partNumber must be an integer between 1 and 10000.', undefined, 'validation-failed');
    }
    validateStorageKey(key);

    const partSize = requestContentLength(c);
    // Security: check signed upload token or write rule
    const signedClaims = await verifySignedUploadQuery(c, bucketName, key, uploadId);
    const serviceKeyBypass = signedClaims
      ? false
      : checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);
    if (!signedClaims && !serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(
        bucketConfig.access?.write,
        auth,
        { key, size: partSize ?? 0, contentType: 'application/octet-stream' },
        'write',
        bucketName,
        release,
      );
    }
    if (signedClaims?.maxBytes != null && partSize == null) {
      throw new FlareBaseError(400, 'Signed multipart upload parts require Content-Length.', undefined, 'validation-failed');
    }
    if (signedClaims?.maxBytes != null && partSize === 0) {
      throw new FlareBaseError(400, 'Signed multipart upload parts must contain at least one byte.', undefined, 'validation-failed');
    }

    const fullKey = r2Key(bucketName, key);
    const multipartUpload = getObjectStorage(c.env).resumeMultipartUpload(fullKey, uploadId);

    if (signedClaims?.maxBytes != null && partSize !== null) {
      const reserved = await reserveSignedMultipartUploadBytes(
        getObjectStorage(c.env),
        signedClaims,
        uploadId,
        partSize,
      );
      if (!reserved) {
        await multipartUpload.abort().catch(() => { /* Terminal grant state still blocks continuation. */ });
        await deleteTrackedMultipartParts(c.env, bucketName, key, uploadId);
        throw new FlareBaseError(413, `Signed upload exceeds maxFileSize of ${signedClaims.maxBytes} bytes.`, undefined, 'payload-too-large');
      }
    }

    if (!c.req.raw.body) {
      throw new FlareBaseError(400, 'Request body is required for multipart upload part.', undefined, 'validation-failed');
    }
    const part = await multipartUpload.uploadPart(partNumber, c.req.raw.body);

    // M17: Save part info to independent per-part KV key to avoid read-modify-write lost updates
    const partKey = partTrackingPartKey(bucketName, key, uploadId, part.partNumber);
    const trackedPart: TrackedMultipartPart = { partNumber: part.partNumber, etag: part.etag };
    if (partSize !== null) trackedPart.size = partSize;
    await requireInternalKv(c.env).put(partKey, JSON.stringify(trackedPart), { ttlSeconds: PART_TRACKING_TTL });

    return c.json({
      partNumber: part.partNumber,
      etag: part.etag,
    });
  });

  const completeMultipartUpload = createRoute({
    operationId: 'completeMultipartUpload',
    method: 'post',
    path: '/{bucket}/multipart/complete',
    tags: ['client'],
    summary: 'Complete multipart upload',
    request: {
      params: z.object({ bucket: z.string() }),
      query: z.object({
        key: z.string().optional().openapi({ description: 'Optional signed upload key echoed from a signed upload URL.' }),
        token: z.string().optional().openapi({ description: 'Optional signed upload token for write-rule-bypassing upload grants.' }),
      }),
      body: { content: { 'application/json': { schema: z.object({ uploadId: z.string(), key: z.string(), parts: z.array(z.object({ partNumber: z.number(), etag: z.string() })) }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
      413: { description: 'Payload too large', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(completeMultipartUpload, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const body = await c.req.json<{
      uploadId: string;
      key: string;
      parts: Array<{ partNumber: number; etag: string }>;
    }>();

    if (!body.uploadId || !body.key || !body.parts?.length) {
      throw new FlareBaseError(400, 'Missing required fields: uploadId, key, parts.', undefined, 'validation-failed');
    }
    validateStorageKey(body.key);

    // Security: check signed upload token or write rule
    const signedClaims = await verifySignedUploadQuery(c, bucketName, body.key, body.uploadId);
    const serviceKeyBypass = signedClaims
      ? false
      : checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);
    if (!signedClaims && !serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(
        bucketConfig.access?.write,
        auth,
        { key: body.key, size: 0, contentType: 'application/octet-stream' },
        'write',
        bucketName,
        release,
      );
    }
    if (signedClaims?.maxBytes != null) {
      await assertSignedMultipartSizeWithinLimit(c, bucketName, body.key, body.uploadId, body.parts, signedClaims.maxBytes);
    }
    const fullKey = r2Key(bucketName, body.key);
    const multipartUpload = getObjectStorage(c.env).resumeMultipartUpload(fullKey, body.uploadId);

    const obj = await multipartUpload.complete(body.parts);

    // M17: Clean up KV part tracking data after successful completion
    await deleteTrackedMultipartParts(c.env, bucketName, body.key, body.uploadId);

    const auth = c.get('auth') as AuthContext | null;
    const hooks = getStorageHooks(c.env, bucketName);
    if (hooks?.afterUpload) {
      const meta = buildMetadata(obj);
      const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
      requireRequestBackground(c).waitUntil(
        Promise.resolve(hooks.afterUpload(auth, meta, hookCtx)).catch((err) => {
          console.error('[FlareBase] afterUpload hook error:', err);
        }),
      );
    }

    // afterUpload — plugin-registered storage hooks (multipart complete, metadata only, non-blocking)
    executeStorageHooks('afterUpload', { ...buildMetadata(obj), bucket: bucketName }, auth, requireRequestBackground(c), c.env, getWorkerUrl(c.req.url, c.env));

    return c.json(buildMetadata(obj));
  });

  const abortMultipartUpload = createRoute({
    operationId: 'abortMultipartUpload',
    method: 'post',
    path: '/{bucket}/multipart/abort',
    tags: ['client'],
    summary: 'Abort multipart upload',
    request: {
      params: z.object({ bucket: z.string() }),
      query: z.object({
        key: z.string().optional().openapi({ description: 'Optional signed upload key echoed from a signed upload URL.' }),
        token: z.string().optional().openapi({ description: 'Optional signed upload token for write-rule-bypassing upload grants.' }),
      }),
      body: { content: { 'application/json': { schema: z.object({ uploadId: z.string(), key: z.string() }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(abortMultipartUpload, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const body = await c.req.json<{ uploadId: string; key: string }>();
    if (!body.uploadId || !body.key) {
      throw new FlareBaseError(400, 'Missing required fields: uploadId, key.', undefined, 'validation-failed');
    }
    validateStorageKey(body.key);

    // Security: check signed upload token or write rule
    const signedClaims = await verifySignedUploadQuery(c, bucketName, body.key, body.uploadId);
    const serviceKeyBypass = signedClaims
      ? false
      : checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);
    if (!signedClaims && !serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(
        bucketConfig.access?.write,
        auth,
        { key: body.key, size: 0, contentType: 'application/octet-stream' },
        'write',
        bucketName,
        release,
      );
    }
    const fullKey = r2Key(bucketName, body.key);
    const multipartUpload = getObjectStorage(c.env).resumeMultipartUpload(fullKey, body.uploadId);
    await multipartUpload.abort();

    // M17: Clean up KV part tracking data after abort
    await deleteTrackedMultipartParts(c.env, bucketName, body.key, body.uploadId);

    return c.json({ ok: true });
  });
}
