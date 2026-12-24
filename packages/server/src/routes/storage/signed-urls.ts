import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { FlareBaseError } from '@flarebase/shared';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import type { AuthContext } from '@flarebase/shared';
import { resolvePublicRequestOrigin } from '../../lib/public-origin.js';
import {
  parseByteSize,
  signedFileMetadataFromObject,
  createSignedToken,
  createSignedUploadToken,
  parseDuration,
} from './signed-tokens.js';
import {
  checkStorageRule,
  getBucketConfig,
  checkServiceKey,
  r2Key,
  validateStorageKey,
  buildMetadata,
} from './shared.js';

export function registerStorageSignedUrlRoutes(storage: RelaxedInstance<HonoEnv>): void {
  // ─── Signed URL (for private downloads) ───

  const createSignedDownloadUrl = createRoute({
    operationId: 'createSignedDownloadUrl',
    method: 'post',
    path: '/{bucket}/signed-url',
    tags: ['client'],
    summary: 'Create signed download URL',
    request: {
      params: z.object({ bucket: z.string() }),
      body: { content: { 'application/json': { schema: z.object({ key: z.string(), expiresIn: z.string().optional() }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(createSignedDownloadUrl, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const body = await c.req.json<{ key: string; expiresIn?: string }>();
    if (!body.key) {
      throw new FlareBaseError(400, 'Missing required field: key.', undefined, 'validation-failed');
    }
    validateStorageKey(body.key);

    // Check file exists
    const fullKey = r2Key(bucketName, body.key);
    const obj = await getObjectStorage(c.env).head(fullKey);
    if (!obj) {
      throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
    }

    // A signed URL delegates this exact object's read authority. Evaluate the
    // rule against its real metadata just like a direct download; a bucket/list
    // check with an empty resource must never authorize every key in the bucket.
    const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:read`, c.req);
    if (!serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(bucketConfig.access?.read, auth, buildMetadata(obj), 'read', bucketName, release);
    }

    const expiresInMs = parseDuration(body.expiresIn || '1h');
    const expiresAt = Date.now() + expiresInMs;

    // Fail-closed: refuse to create signed URL without secret
    const secret = c.env.JWT_USER_SECRET;
    if (!secret) {
      throw new FlareBaseError(500, 'Signed URLs require JWT_USER_SECRET to be configured.', undefined, 'internal-error');
    }
    const token = await createSignedToken(body.key, bucketName, expiresAt, secret, {
      file: signedFileMetadataFromObject(obj),
    });

    // Build signed URL
    const signedUrl = new URL(
      `/api/storage/${encodeURIComponent(bucketName)}/${encodeURIComponent(body.key)}`,
      resolvePublicRequestOrigin(c.req),
    );
    signedUrl.searchParams.set('token', token);

    return c.json({ url: signedUrl.href, expiresAt: new Date(expiresAt).toISOString() });
  });

  // ─── Batch Signed URLs ───

  const createSignedDownloadUrls = createRoute({
    operationId: 'createSignedDownloadUrls',
    method: 'post',
    path: '/{bucket}/signed-urls',
    tags: ['client'],
    summary: 'Batch create signed download URLs',
    request: {
      params: z.object({ bucket: z.string() }),
      body: { content: { 'application/json': { schema: z.object({ keys: z.array(z.string()), expiresIn: z.string().optional() }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(createSignedDownloadUrls, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const body = await c.req.json<{ keys: string[]; expiresIn?: string }>();
    if (!body.keys || !Array.isArray(body.keys) || body.keys.length === 0) {
      throw new FlareBaseError(400, 'Missing required field: keys (non-empty array).', undefined, 'validation-failed');
    }
    if (body.keys.length > 100) {
      throw new FlareBaseError(400, 'Maximum 100 keys per batch signed URL request.', undefined, 'validation-failed');
    }

    const secret = c.env.JWT_USER_SECRET;
    if (!secret) {
      throw new FlareBaseError(500, 'Signed URLs require JWT_USER_SECRET to be configured.', undefined, 'internal-error');
    }

    const expiresInMs = parseDuration(body.expiresIn || '1h');
    const expiresAt = Date.now() + expiresInMs;
    const publicOrigin = resolvePublicRequestOrigin(c.req);
    const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:read`, c.req);
    const auth = c.get('auth') as AuthContext | null;

    const urls: Array<{ key: string; url: string; expiresAt: string }> = [];

    for (const key of body.keys) validateStorageKey(key);
    for (const key of body.keys) {
      const fullKey = r2Key(bucketName, key);
      const obj = await getObjectStorage(c.env).head(fullKey);
      if (!obj) continue; // skip non-existent files

      if (!serviceKeyBypass) {
        checkStorageRule(bucketConfig.access?.read, auth, buildMetadata(obj), 'read', bucketName, release);
      }

      const token = await createSignedToken(key, bucketName, expiresAt, secret, {
        file: signedFileMetadataFromObject(obj),
      });
      const signedUrl = new URL(
        `/api/storage/${encodeURIComponent(bucketName)}/${encodeURIComponent(key)}`,
        publicOrigin,
      );
      signedUrl.searchParams.set('token', token);
      urls.push({
        key,
        url: signedUrl.href,
        expiresAt: new Date(expiresAt).toISOString(),
      });
    }

    return c.json({ urls });
  });

  // ─── Signed Upload URL ───

  const createSignedUploadUrl = createRoute({
    operationId: 'createSignedUploadUrl',
    method: 'post',
    path: '/{bucket}/signed-upload-url',
    tags: ['client'],
    summary: 'Create signed upload URL',
    request: {
      params: z.object({ bucket: z.string() }),
      body: { content: { 'application/json': { schema: z.object({ key: z.string(), expiresIn: z.string().optional(), maxFileSize: z.string().optional() }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(createSignedUploadUrl, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);

    const body = await c.req.json<{ key: string; expiresIn?: string; maxFileSize?: string }>();
    if (!body.key) {
      throw new FlareBaseError(400, 'Missing required field: key.', undefined, 'validation-failed');
    }
    validateStorageKey(body.key);
    const maxBytes = parseByteSize(body.maxFileSize);

    // Security: check write rule at URL generation time with populated file metadata
    if (!serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(
        bucketConfig.access?.write,
        auth,
        { key: body.key, size: maxBytes ?? 0, contentType: 'application/octet-stream' },
        'write',
        bucketName,
        release,
      );
    }

    const expiresInMs = parseDuration(body.expiresIn || '30m');
    const expiresAt = Date.now() + expiresInMs;

    // Fail-closed: refuse to create signed URL without secret
    const secret = c.env.JWT_USER_SECRET;
    if (!secret) {
      throw new FlareBaseError(500, 'Signed URLs require JWT_USER_SECRET to be configured.', undefined, 'internal-error');
    }
    const token = await createSignedUploadToken(body.key, bucketName, expiresAt, secret, maxBytes);

    // Build signed upload URL (uploads go through our Worker endpoint with the token)
    const signedUrl = new URL(
      `/api/storage/${encodeURIComponent(bucketName)}/upload`,
      resolvePublicRequestOrigin(c.req),
    );
    signedUrl.searchParams.set('token', token);
    signedUrl.searchParams.set('key', body.key);

    // Add uploadedBy from auth context
    const auth = c.get('auth') as AuthContext | null;

    return c.json({
      url: signedUrl.href,
      expiresAt: new Date(expiresAt).toISOString(),
      maxFileSize: body.maxFileSize ?? null,
      uploadedBy: auth?.id || null,
    });
  });
}
