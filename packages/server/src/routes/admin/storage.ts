import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import type { Env } from '../../types.js';
import { hasStorageBody, type StorageListOptions } from '../../lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { FlareBaseError } from '@flarebase/shared';
import { parseConfig } from '../../lib/runtime-config.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { INTERNAL_STORAGE_NAMESPACE } from '../../lib/signed-upload-grants.js';
import { createSignedToken, parseDuration } from '../storage/signed-tokens.js';
import { validateStorageKey } from '../storage/shared.js';
import {
  applyStorageContentSecurityHeaders,
  normalizeStorageContentType,
} from '../../lib/storage-content-security.js';
import { resolvePublicRequestOrigin } from '../../lib/public-origin.js';

function requireAdminStorageBucket(env: Env, bucketName: string): void {
  if (bucketName === INTERNAL_STORAGE_NAMESPACE) {
    throw new FlareBaseError(404, `Bucket "${bucketName}" not found.`, undefined, 'not-found');
  }
  const config = parseConfig(env);
  const buckets = config?.storage?.buckets;
  if (!buckets || !Object.hasOwn(buckets, bucketName)) {
    throw new FlareBaseError(404, `Bucket "${bucketName}" not found.`, undefined, 'not-found');
  }
}

function validateAdminStoragePrefix(userPrefix: string): void {
  if (!userPrefix) return;
  const trimmed = userPrefix.endsWith('/') ? userPrefix.slice(0, -1) : userPrefix;
  if (trimmed) {
    validateStorageKey(trimmed);
  }
}

export function registerAdminStorageRoutes(api: RelaxedInstance<HonoEnv>): void {
  // ─── Storage API ───

  // GET /admin/api/data/storage/buckets — list configured buckets
  const adminListBuckets = createRoute({
    operationId: 'adminListBuckets',
    method: 'get',
    path: '/storage/buckets',
    tags: ['admin'],
    summary: 'List configured storage buckets',
    responses: {
      200: { description: 'Buckets list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminListBuckets, (c) => {
    try {
      const config = parseConfig(c.env);
      const buckets = Object.keys(config?.storage?.buckets || {});
      return c.json({ buckets });
    } catch {
      return c.json({ buckets: [] });
    }
  });

  // GET /admin/api/data/storage/buckets/:name/objects — list objects in a bucket
  const adminListBucketObjects = createRoute({
    operationId: 'adminListBucketObjects',
    method: 'get',
    path: '/storage/buckets/{name}/objects',
    tags: ['admin'],
    summary: 'List objects in a storage bucket',
    request: {
      params: z.object({ name: z.string() }),
    },
    responses: {
      200: { description: 'Objects list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminListBucketObjects, async (c) => {
    const bucketName = c.req.param('name')!;
    requireAdminStorageBucket(c.env, bucketName);
    const userPrefix = c.req.query('prefix') || '';
    validateAdminStoragePrefix(userPrefix);
    const delimiter = c.req.query('delimiter') || '';
    const prefix = `${bucketName}/${userPrefix}`;
    const cursor = c.req.query('cursor');
    const rawLimit = Number.parseInt(c.req.query('limit') || '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 1000)) : 50;

    const listOptions: StorageListOptions = { prefix, limit, include: ['httpMetadata'] };
    if (cursor) listOptions.cursor = cursor;
    if (delimiter) listOptions.delimiter = delimiter;

    const result = await getObjectStorage(c.env).list(listOptions);
    const objects = result.objects.map((obj) => ({
      key: obj.key.replace(`${bucketName}/`, ''),
      size: obj.size,
      uploaded: obj.uploadedAt.toISOString(),
      httpMetadata: obj.httpMetadata,
    }));

    // Extract folder names from delimited prefixes
    const folders = (result.delimitedPrefixes || []).map((p: string) => p.replace(`${bucketName}/`, ''));

    return c.json({
      objects,
      folders,
      cursor: result.truncated ? result.cursor : null,
    });
  });

  // GET /admin/api/data/storage/buckets/:name/objects/:key — get object content (for preview)
  const adminGetBucketObject = createRoute({
    operationId: 'adminGetBucketObject',
    method: 'get',
    path: '/storage/buckets/{name}/objects/{key}',
    tags: ['admin'],
    summary: 'Get a storage object content',
    request: {
      params: z.object({ name: z.string(), key: z.string() }),
    },
    responses: {
      200: { description: 'Object content' },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminGetBucketObject, async (c) => {
    const bucketName = c.req.param('name')!;
    requireAdminStorageBucket(c.env, bucketName);
    const key = c.req.param('key')!;
    validateStorageKey(key);
    const fullKey = `${bucketName}/${key}`;
    const obj = await getObjectStorage(c.env).get(fullKey);
    if (!obj || !hasStorageBody(obj)) throw new FlareBaseError(404, 'Object not found.', undefined, 'not-found');
    const headers = new Headers();
    applyStorageContentSecurityHeaders(headers, key, obj.httpMetadata?.contentType);
    headers.set('Cache-Control', 'private, max-age=3600');
    return new Response(obj.body, { headers });
  });

  // DELETE /admin/api/data/storage/buckets/:name/objects/:key+ — delete an object
  const adminDeleteBucketObject = createRoute({
    operationId: 'adminDeleteBucketObject',
    method: 'delete',
    path: '/storage/buckets/{name}/objects/{key}',
    tags: ['admin'],
    summary: 'Delete a storage object',
    request: {
      params: z.object({ name: z.string(), key: z.string() }),
    },
    responses: {
      200: { description: 'Object deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminDeleteBucketObject, async (c) => {
    const bucketName = c.req.param('name')!;
    requireAdminStorageBucket(c.env, bucketName);
    const key = c.req.param('key')!;
    validateStorageKey(key);
    const fullKey = `${bucketName}/${key}`;

    await getObjectStorage(c.env).delete(fullKey);
    return c.json({ ok: true, deleted: fullKey });
  });

  // GET /admin/api/data/storage/buckets/:name/stats — bucket statistics
  const adminGetBucketStats = createRoute({
    operationId: 'adminGetBucketStats',
    method: 'get',
    path: '/storage/buckets/{name}/stats',
    tags: ['admin'],
    summary: 'Get bucket statistics (total objects and size)',
    request: {
      params: z.object({ name: z.string() }),
    },
    responses: {
      200: { description: 'Bucket stats', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetBucketStats, async (c) => {
    const bucketName = c.req.param('name')!;
    requireAdminStorageBucket(c.env, bucketName);
    let totalObjects = 0;
    let totalSize = 0;
    let listCursor: string | undefined;

    do {
      const listOptions: StorageListOptions = { prefix: `${bucketName}/`, limit: 1000 };
      if (listCursor) listOptions.cursor = listCursor;
      const result = await getObjectStorage(c.env).list(listOptions);
      for (const obj of result.objects) {
        totalObjects++;
        totalSize += obj.size;
      }
      listCursor = result.truncated ? result.cursor : undefined;
    } while (listCursor);

    return c.json({ totalObjects, totalSize });
  });

  // POST /admin/api/data/storage/buckets/:name/signed-url — create signed download URL
  const adminCreateSignedUrl = createRoute({
    operationId: 'adminCreateSignedUrl',
    method: 'post',
    path: '/storage/buckets/{name}/signed-url',
    tags: ['admin'],
    summary: 'Create a signed download URL for a storage object',
    request: {
      params: z.object({ name: z.string() }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              key: z.string(),
              expiresIn: z.string().optional(),
            }),
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Signed URL created', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
      500: { description: 'Server error', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminCreateSignedUrl, async (c) => {
    const bucketName = c.req.param('name')!;
    requireAdminStorageBucket(c.env, bucketName);
    const body = await c.req.json<{ key: string; expiresIn?: string }>();

    if (!body.key) {
      throw new FlareBaseError(400, 'Missing required field: key.', undefined, 'validation-failed');
    }
    validateStorageKey(body.key);

    // Check file exists
    const fullKey = `${bucketName}/${body.key}`;
    const obj = await getObjectStorage(c.env).head(fullKey);
    if (!obj) {
      throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
    }

    const secret = c.env.JWT_USER_SECRET;
    if (!secret) {
      throw new FlareBaseError(500, 'Signed URLs require JWT_USER_SECRET to be configured.', undefined, 'internal-error');
    }

    const expiresInMs = parseDuration(body.expiresIn || '1h');
    const expiresAt = Date.now() + expiresInMs;
    const token = await createSignedToken(body.key, bucketName, expiresAt, secret, {
      file: {
        size: obj.size,
        contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
        etag: obj.etag,
        uploadedAt: obj.uploadedAt?.toISOString(),
      },
    });

    // Build signed URL using the public storage endpoint
    const signedUrl = new URL(
      `/api/storage/${encodeURIComponent(bucketName)}/${encodeURIComponent(body.key)}`,
      resolvePublicRequestOrigin(c.req),
    );
    signedUrl.searchParams.set('token', token);

    return c.json({
      url: signedUrl.href,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  });
}

export function registerAdminStorageUploadRoute(api: RelaxedInstance<HonoEnv>): void {
  // ─── Storage Upload (Admin JWT) ───

  // POST /admin/api/data/storage/buckets/:name/upload — upload file to R2
  const adminUploadFile = createRoute({
    operationId: 'adminUploadFile',
    method: 'post',
    path: '/storage/buckets/{name}/upload',
    tags: ['admin'],
    summary: 'Upload file to R2 storage',
    request: {
      params: z.object({ name: z.string() }),
      body: {
        content: { 'multipart/form-data': { schema: z.object({}).passthrough() } },
        required: true,
      },
    },
    responses: {
      201: { description: 'File uploaded', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Bucket not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminUploadFile, async (c) => {
    const bucketName = c.req.param('name')!;
    requireAdminStorageBucket(c.env, bucketName);

    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      throw new FlareBaseError(400, 'Expected multipart/form-data request body.', undefined, 'validation-failed');
    }
    const file = formData.get('file') as File | null;
    if (!file) throw new FlareBaseError(400, 'No file provided. Use "file" form field.', undefined, 'validation-failed');

    const key = (formData.get('key') as string) || file.name;
    if (!key) throw new FlareBaseError(400, 'File key is required.', undefined, 'validation-failed');
    validateStorageKey(key);
    const contentType = normalizeStorageContentType(file.type);

    const fullKey = `${bucketName}/${key}`;
    const result = await getObjectStorage(c.env).put(fullKey, file.stream(), {
      httpMetadata: { contentType },
      customMetadata: { uploadedBy: 'admin', originalName: file.name },
    });

    if (!result) throw new FlareBaseError(500, 'Failed to upload file to R2.', undefined, 'internal-error');

    return c.json({
      ok: true,
      key,
      size: file.size,
      contentType,
    }, 201);
  });
}
