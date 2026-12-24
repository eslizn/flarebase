import { requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { FlareBaseError } from '@flarebase/shared';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import type { AuthContext, WriteFileMeta } from '@flarebase/shared';
import { getWorkerUrl } from '../../lib/functions.js';
import { normalizeStorageContentType } from '../../lib/storage-content-security.js';
import { consumeSignedUploadGrant } from '../../lib/signed-upload-grants.js';
import { type SignedTokenClaims, verifySignedToken } from './signed-tokens.js';
import {
  executeStorageHooks,
  normalizeStorageHookError,
  executeBlockingStorageHooks,
  checkStorageRule,
  getBucketConfig,
  checkServiceKey,
  parseCustomMetadataRecord,
  r2Key,
  validateStorageKey,
  buildMetadata,
  getStorageHooks,
  buildStorageHookCtx,
} from './shared.js';

export function registerStorageUploadRoutes(storage: RelaxedInstance<HonoEnv>): void {
  // ─── Upload ───

  const uploadFile = createRoute({
    operationId: 'uploadFile',
    method: 'post',
    path: '/{bucket}/upload',
    tags: ['client'],
    summary: 'Upload file',
    request: {
      params: z.object({ bucket: z.string() }),
      query: z.object({
        key: z.string().optional().openapi({ description: 'Optional signed upload key echoed from a signed upload URL.' }),
        token: z.string().optional().openapi({ description: 'Optional signed upload token for write-rule-bypassing upload grants.' }),
      }),
      body: { content: { 'multipart/form-data': { schema: z.object({}).passthrough() } }, required: true },
    },
    responses: {
      201: { description: 'File uploaded', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
      413: { description: 'Payload too large', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.use('/:bucket/upload', async (c, next) => {
    if (c.req.method === 'POST') {
      const token = c.req.query('token');
      const tokenKey = c.req.query('key');
      const secret = c.env.JWT_USER_SECRET;
      const rawContentLength = c.req.header('Content-Length');
      if (token && tokenKey && secret && rawContentLength) {
        const contentLength = Number(rawContentLength);
        if (Number.isFinite(contentLength)) {
          const bucketName = c.req.param('bucket')!;
          getBucketConfig(c.env, bucketName);
          const verified = await verifySignedToken(token, tokenKey, bucketName, secret);
          if (
            verified.valid
            && verified.claims.purpose === 'upload'
            && verified.claims.maxBytes != null
            && contentLength > verified.claims.maxBytes + 1024 * 1024
          ) {
            await consumeSignedUploadGrant(getObjectStorage(c.env), verified.claims);
            throw new FlareBaseError(
              413,
              `Signed upload exceeds maxFileSize of ${verified.claims.maxBytes} bytes.`,
              undefined,
              'payload-too-large',
            );
          }
        }
      }
    }
    await next();
  });

  storage.openapi(uploadFile, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    // Security: signed upload token OR write rule
    const token = c.req.query('token');
    const tokenKey = c.req.query('key');
    let skipRules = false;
    let signedClaims: SignedTokenClaims | null = null;

    if (token && tokenKey) {
      const secret = c.env.JWT_USER_SECRET;
      if (secret) {
        const verified = await verifySignedToken(token, tokenKey, bucketName, secret);
        if (verified.valid && verified.claims.purpose === 'upload') {
          // A signed URL authorizes exactly one request attempt, not one
          // successful parse. Consume before reading attacker-controlled body
          // bytes so malformed and oversized replays cannot multiply ingress or
          // Worker memory cost with the same grant.
          await consumeSignedUploadGrant(getObjectStorage(c.env), verified.claims);
          skipRules = true;
          signedClaims = verified.claims;
        }
      }
      // secret absent → ignore token, fall through to rule evaluation (asymmetric fail-closed,)
    }

    // Parse multipart form data first — needed to get actual file size/type for write rule (§19)
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      throw new FlareBaseError(400, 'Expected multipart/form-data request body.', undefined, 'validation-failed');
    }
    const file = formData.get('file') as File | null;
    const key = formData.get('key') as string | null;
    const customMetadataStr = formData.get('customMetadata') as string | null;

    if (!file || !key) {
      throw new FlareBaseError(400, 'Missing required fields: file and key.', undefined, 'validation-failed');
    }
    validateStorageKey(key);
    const contentType = normalizeStorageContentType(file.type);
    if (skipRules && tokenKey !== key) {
      throw new FlareBaseError(400, 'Signed upload key mismatch between query and form body.', undefined, 'validation-failed');
    }

    if (signedClaims?.maxBytes != null && file.size > signedClaims.maxBytes) {
      throw new FlareBaseError(413, `Signed upload exceeds maxFileSize of ${signedClaims.maxBytes} bytes.`, undefined, 'payload-too-large');
    }

    if (!skipRules) {
      const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);
      if (!serviceKeyBypass) {
        const auth = c.get('auth') as AuthContext | null;
        // §19: WriteFileMeta uses actual file metadata from form data
        const writeFileMeta: WriteFileMeta = {
          size: file.size,
          contentType,
          key: key,
        };
        checkStorageRule(bucketConfig.access?.write, auth, writeFileMeta, 'write', bucketName, release);
      }
    }

    // §5/§19: maxFileSize/allowedMimeTypes removed — write rule handles validation.
    // Parse custom metadata
    let customMetadata: Record<string, string> = {};
    if (customMetadataStr) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(customMetadataStr);
      } catch {
        throw new FlareBaseError(400, 'Invalid JSON in customMetadata.', undefined, 'validation-failed');
      }
      customMetadata = parseCustomMetadataRecord(parsed);
    }

    const auth = c.get('auth') as AuthContext | null;
    if (auth?.id) {
      customMetadata.uploadedBy = auth.id as string;
    } else {
      delete customMetadata.uploadedBy;
    }

    // Plugin blocking storage hooks (beforeUpload)
    const pluginMeta = await executeBlockingStorageHooks('beforeUpload', { key, bucket: bucketName, size: file.size, contentType } as WriteFileMeta & { bucket: string }, auth, c.env, getWorkerUrl(c.req.url, c.env));
    if (pluginMeta) Object.assign(customMetadata, pluginMeta);

    // beforeUpload hook — blocking, can inject custom metadata or reject
    const hooks = getStorageHooks(c.env, bucketName);
    if (hooks?.beforeUpload) {
      const writeFileMeta: WriteFileMeta = { size: file.size, contentType, key };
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

    // Upload to R2 — use arrayBuffer() instead of stream() for wrangler dev compatibility.
    // ReadableStream uploads can return null in wrangler local R2 emulation.
    const fullKey = r2Key(bucketName, key);
    const buf = await file.arrayBuffer();
    const obj = await getObjectStorage(c.env).put(fullKey, buf, {
      httpMetadata: {
        contentType,
      },
      customMetadata,
    });

    if (!obj) {
      throw new FlareBaseError(500, `Failed to upload file '${key}' to bucket '${bucketName}'. R2 put() returned null — check that the STORAGE R2 binding is correctly configured in wrangler.toml and the bucket exists.`, undefined, 'internal-error');
    }

    // afterUpload hook — fire-and-forget (config-level)
    if (hooks?.afterUpload) {
      const meta = buildMetadata(obj);
      const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
      requireRequestBackground(c).waitUntil(
        Promise.resolve(hooks.afterUpload(auth, meta, hookCtx)).catch((err) => {
          console.error('[FlareBase] afterUpload hook error:', err);
        }),
      );
    }

    // afterUpload — plugin-registered storage hooks (metadata only, non-blocking)
    executeStorageHooks('afterUpload', { ...buildMetadata(obj), bucket: bucketName }, auth, requireRequestBackground(c), c.env, getWorkerUrl(c.req.url, c.env));

    return c.json(buildMetadata(obj), 201);
  });
}
