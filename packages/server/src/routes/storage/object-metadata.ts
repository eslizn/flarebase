import { requireRequestBackground } from '../../lib/worker-bindings.js';
import type { Context } from 'hono';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { hasStorageBody, type StorageObject } from '../../lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { FlareBaseError } from '@flarebase/shared';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import type { AuthContext, R2FileMeta } from '@flarebase/shared';
import { getWorkerUrl } from '../../lib/functions.js';
import { normalizeStorageContentType } from '../../lib/storage-content-security.js';
import { verifySignedDownloadQuery, assertSignedDownloadObjectMatches } from './signed-tokens.js';
import {
  executeStorageHooks,
  checkStorageRule,
  getBucketConfig,
  checkServiceKey,
  parseCustomMetadataRecord,
  r2Key,
  buildMetadata,
  createDownloadHeaders,
  getStoredObject,
  resolveStorageKey,
} from './shared.js';

// ─── Metadata ───

const getFileMetadata = createRoute({
  operationId: 'getFileMetadata',
  method: 'get',
  path: '/{bucket}/{key}/metadata',
  tags: ['client'],
  summary: 'Get file metadata',
  request: {
    params: z.object({ bucket: z.string(), key: z.string() }),
  },
  responses: {
    200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

export const handleGetFileMetadata = async (c: Context<HonoEnv>) => {
  const bucketName = c.req.param('bucket')!;
  const key = resolveStorageKey(c, bucketName, { suffix: '/metadata' });
  const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

  const fullKey = r2Key(bucketName, key);
  const obj = await getStoredObject(getObjectStorage(c.env), fullKey);
  if (!obj) {
    throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
  }

  // Security: check read rule with resource context
  const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:read`, c.req);
  if (!serviceKeyBypass) {
    const auth = c.get('auth') as AuthContext | null;
    const resource = buildMetadata(obj);
    checkStorageRule(bucketConfig.access?.read, auth, resource, 'read', bucketName, release);
  }

  return c.json(buildMetadata(obj));
};

const updateFileMetadata = createRoute({
  operationId: 'updateFileMetadata',
  method: 'patch',
  path: '/{bucket}/{key}/metadata',
  tags: ['client'],
  summary: 'Update file metadata',
  request: {
    params: z.object({ bucket: z.string(), key: z.string() }),
    body: { content: { 'application/json': { schema: z.object({ customMetadata: z.record(z.string(), z.string()).optional(), contentType: z.string().optional() }) } }, required: true },
  },
  responses: {
    200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

export const handleUpdateFileMetadata = async (c: Context<HonoEnv>) => {
  const bucketName = c.req.param('bucket')!;
  const key = resolveStorageKey(c, bucketName, { suffix: '/metadata' });
  const { bucketConfig, release } = getBucketConfig(c.env, bucketName);
  const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:write`, c.req);

  const fullKey = r2Key(bucketName, key);
  const objectStorage = getObjectStorage(c.env);
  const existingHead = await getStoredObject(objectStorage, fullKey);
  if (!existingHead) {
    throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
  }

  let existingBody: StorageObject | null = hasStorageBody(existingHead) ? existingHead : null;
  try {
    let body: { customMetadata?: unknown; contentType?: string };
    try {
      body = await c.req.json<{ customMetadata?: unknown; contentType?: string }>();
    } catch {
      throw new FlareBaseError(400, 'Invalid JSON body for metadata update.', undefined, 'validation-failed');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new FlareBaseError(400, 'Invalid JSON body for metadata update.', undefined, 'validation-failed');
    }

    const validatedCustom = parseCustomMetadataRecord(body.customMetadata);
    const newCustomMetadata: Record<string, string> = {
      ...(existingHead.customMetadata ?? {}),
      ...validatedCustom,
    };
    if (existingHead.customMetadata?.uploadedBy) {
      newCustomMetadata.uploadedBy = existingHead.customMetadata.uploadedBy;
    } else {
      delete newCustomMetadata.uploadedBy;
    }
    const newContentType = normalizeStorageContentType(
      typeof body.contentType === 'string' && body.contentType
        ? body.contentType
        : existingHead.httpMetadata?.contentType,
    );

    // Security: check write rule against target metadata/contentType before fetching full object body
    if (!serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      const resource: R2FileMeta = {
        ...buildMetadata(existingHead),
        contentType: newContentType,
        customMetadata: newCustomMetadata,
      };
      checkStorageRule(bucketConfig.access?.write, auth, resource, 'write', bucketName, release);
    }

    if (!existingBody) {
      const fetched = await objectStorage.get(
        fullKey,
        existingHead.etag ? { ifMatch: existingHead.etag } : undefined,
      );
      if (!fetched) {
        throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
      }
      if (!hasStorageBody(fetched)) {
        throw new FlareBaseError(409, 'File changed while updating metadata. Retry the request.', undefined, 'conflict');
      }
      existingBody = fetched;
    }

    // R2 doesn't support metadata-only update — re-put with same body and optimistic ETag guard
    const expectedEtag = existingBody.etag || existingHead.etag;
    const obj = await objectStorage.put(fullKey, existingBody.body, {
      httpMetadata: { contentType: newContentType },
      customMetadata: newCustomMetadata,
      ...(expectedEtag ? { condition: { kind: 'if-match' as const, etag: expectedEtag } } : {}),
    });
    existingBody = null;

    if (!obj) {
      if (expectedEtag) {
        throw new FlareBaseError(409, 'File changed while updating metadata. Retry the request.', undefined, 'conflict');
      }
      throw new FlareBaseError(500, 'Failed to update metadata.', undefined, 'internal-error');
    }

    // onMetadataUpdate — plugin-registered storage hooks (metadata only, non-blocking)
    executeStorageHooks('onMetadataUpdate', { ...buildMetadata(obj), bucket: bucketName }, c.get('auth') as AuthContext | null, requireRequestBackground(c), c.env, getWorkerUrl(c.req.url, c.env));

    return c.json(buildMetadata(obj));
  } catch (err) {
    await existingBody?.body?.cancel?.().catch(() => {});
    throw err;
  }
};

// ─── Exists (HEAD) ───

const checkFileExists = createRoute({
  operationId: 'checkFileExists',
  method: 'head',
  path: '/{bucket}/{key}',
  tags: ['client'],
  summary: 'Check if file exists',
  request: {
    params: z.object({ bucket: z.string(), key: z.string() }),
  },
  responses: {
    200: { description: 'File exists' },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    412: { description: 'Signed object version changed', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

export const handleCheckFileExists = async (c: Context<HonoEnv>) => {
  const bucketName = c.req.param('bucket')!;
  const key = resolveStorageKey(c, bucketName);
  const { bucketConfig, release } = getBucketConfig(c.env, bucketName);
  const signedClaims = await verifySignedDownloadQuery(c, bucketName, key);

  const fullKey = r2Key(bucketName, key);
  const obj = await getStoredObject(getObjectStorage(c.env), fullKey);
  if (!obj) {
    throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
  }
  assertSignedDownloadObjectMatches(signedClaims, obj);
  const fileMeta = buildMetadata(obj);

  // Security: check read rule
  const serviceKeyBypass = signedClaims
    ? false
    : checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:read`, c.req);
  if (!signedClaims && !serviceKeyBypass) {
    const auth = c.get('auth') as AuthContext | null;
    checkStorageRule(bucketConfig.access?.read, auth, fileMeta, 'read', bucketName, release);
  }

  const headers = createDownloadHeaders(fileMeta, signedClaims);
  headers.set('Content-Length', String(fileMeta.size));
  return new Response(null, { status: 200, headers });
};

export function registerStorageMetadataRoutes(storage: RelaxedInstance<HonoEnv>): void {
  storage.openapi(getFileMetadata, handleGetFileMetadata);
  storage.openapi(updateFileMetadata, handleUpdateFileMetadata);
  storage.openapi(checkFileExists, handleCheckFileExists);
}
