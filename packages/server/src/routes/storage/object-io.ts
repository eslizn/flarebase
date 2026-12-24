import { requireRequestBackground } from '../../lib/worker-bindings.js';
import type { Context } from 'hono';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { hasStorageBody, type StorageObject } from '../../lib/cloudflare/r2-types.js';
import { getObjectStorage } from '../../lib/worker-storage.js';
import { FlareBaseError } from '@flarebase/shared';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import type { AuthContext, R2FileMeta } from '@flarebase/shared';
import { getWorkerUrl } from '../../lib/functions.js';
import {
  verifySignedDownloadQuery,
  signedDownloadPreconditionError,
  assertSignedDownloadObjectMatches,
} from './signed-tokens.js';
import {
  executeStorageHooks,
  normalizeStorageHookError,
  executeBlockingStorageHooks,
  checkStorageRule,
  getBucketConfig,
  checkServiceKey,
  r2Key,
  validateStorageKey,
  buildMetadata,
  parseDownloadRange,
  createDownloadHeaders,
  parseStorageListInteger,
  listStorageObjects,
  getStoredObject,
  resolveStorageKey,
  getStorageHooks,
  buildStorageHookCtx,
} from './shared.js';

const downloadFile = createRoute({
  operationId: 'downloadFile',
  method: 'get',
  path: '/{bucket}/{key}',
  tags: ['client'],
  summary: 'Download file',
  request: {
    params: z.object({ bucket: z.string(), key: z.string() }),
  },
  responses: {
    200: { description: 'File content' },
    206: { description: 'Partial file content' },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    412: { description: 'Signed object version changed', content: { 'application/json': { schema: errorResponseSchema } } },
    416: { description: 'Range not satisfiable' },
  },
});

export const handleDownloadFile = async (c: Context<HonoEnv>) => {
  const bucketName = c.req.param('bucket')!;
  const key = resolveStorageKey(c, bucketName);
  const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

  const signedClaims = await verifySignedDownloadQuery(c, bucketName, key);
  const skipRules = signedClaims !== null;

  const fullKey = r2Key(bucketName, key);
  const rangeHeader = c.req.header('Range') ?? c.req.header('range');
  let fileMeta: R2FileMeta;
  let bodyObj: StorageObject | null = null;

  if (rangeHeader) {
    const file = await getObjectStorage(c.env).head(fullKey);
    if (!file) {
      throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
    }
    assertSignedDownloadObjectMatches(signedClaims, file);
    fileMeta = buildMetadata(file);
  } else {
    const expectedEtag = signedClaims?.file?.etag;
    const file = await getObjectStorage(c.env).get(
      fullKey,
      expectedEtag ? { ifMatch: expectedEtag } : undefined,
    );
    if (!file) {
      throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
    }
    bodyObj = hasStorageBody(file) ? file : null;
    try {
      assertSignedDownloadObjectMatches(signedClaims, file);
      if (!bodyObj) throw signedDownloadPreconditionError();
      fileMeta = buildMetadata(file);
    } catch (err) {
      await bodyObj?.body?.cancel?.().catch(() => {});
      throw err;
    }
  }

  try {
    // Security: check read rule
    if (!skipRules) {
      const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:read`, c.req);
      if (!serviceKeyBypass) {
        const auth = c.get('auth') as AuthContext | null;
        checkStorageRule(bucketConfig.access?.read, auth, fileMeta, 'read', bucketName, release);
      }
    }

    // Plugin blocking storage hooks (beforeDownload)
    {
      const dlAuth = c.get('auth') as AuthContext | null;
      await executeBlockingStorageHooks('beforeDownload', { ...fileMeta, bucket: bucketName }, dlAuth, c.env, getWorkerUrl(c.req.url, c.env));
    }

    // beforeDownload hook — blocking, throw to reject
    const hooks = getStorageHooks(c.env, bucketName);
    if (hooks?.beforeDownload) {
      const auth = c.get('auth') as AuthContext | null;
      const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
      try {
        await hooks.beforeDownload(auth, fileMeta, hookCtx);
      } catch (error) {
        throw normalizeStorageHookError(error, 'beforeDownload');
      }
    }

    const parsedRange = parseDownloadRange(rangeHeader, fileMeta.size);
    const headers = createDownloadHeaders(fileMeta, skipRules ? signedClaims : null);

    if (parsedRange.kind === 'unsatisfiable') {
      await bodyObj?.body?.cancel?.().catch(() => {});
      bodyObj = null;
      headers.set('Content-Range', `bytes */${fileMeta.size}`);
      headers.set('Content-Length', '0');
      return new Response(null, { status: 416, headers });
    }

    if (parsedRange.kind === 'partial') {
      await bodyObj?.body?.cancel?.().catch(() => {});
      bodyObj = null;
      const expectedEtag = signedClaims?.file?.etag;
      const rangedObj = await getObjectStorage(c.env).get(fullKey, {
        ...(expectedEtag ? { ifMatch: expectedEtag } : {}),
        range: { offset: parsedRange.offset, length: parsedRange.length },
      });
      if (!rangedObj) {
        throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
      }
      try {
        assertSignedDownloadObjectMatches(signedClaims, rangedObj);
        if (!hasStorageBody(rangedObj)) throw signedDownloadPreconditionError();
      } catch (err) {
        if (hasStorageBody(rangedObj)) {
          await rangedObj.body.cancel?.().catch(() => {});
        }
        throw err;
      }
      headers.set('Content-Length', String(parsedRange.length));
      headers.set('Content-Range', `bytes ${parsedRange.offset}-${parsedRange.end}/${fileMeta.size}`);
      return new Response(rangedObj.body, { status: 206, headers });
    }

    if (!bodyObj) {
      const expectedEtag = signedClaims?.file?.etag;
      const object = await getObjectStorage(c.env).get(
        fullKey,
        expectedEtag ? { ifMatch: expectedEtag } : undefined,
      );
      if (!object) {
        throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
      }
      try {
        assertSignedDownloadObjectMatches(signedClaims, object);
        if (!hasStorageBody(object)) throw signedDownloadPreconditionError();
        bodyObj = object;
      } catch (err) {
        if (hasStorageBody(object)) {
          await object.body.cancel?.().catch(() => {});
        }
        throw err;
      }
    }
    headers.set('Content-Length', String(fileMeta.size));
    const responseBody = bodyObj.body;
    bodyObj = null;
    return new Response(responseBody, { headers });
  } catch (err) {
    await bodyObj?.body?.cancel?.().catch(() => {});
    throw err;
  }
};


// ─── Delete ───

const deleteFile = createRoute({
  operationId: 'deleteFile',
  method: 'delete',
  path: '/{bucket}/{key}',
  tags: ['client'],
  summary: 'Delete file',
  request: {
    params: z.object({ bucket: z.string(), key: z.string() }),
  },
  responses: {
    200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

export const handleDeleteFile = async (c: Context<HonoEnv>) => {
  const bucketName = c.req.param('bucket')!;
  const key = resolveStorageKey(c, bucketName);
  const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

  const fullKey = r2Key(bucketName, key);

  // Get existing file for resource context
  const existing = await getStoredObject(getObjectStorage(c.env), fullKey);
  if (!existing) {
    throw new FlareBaseError(404, 'File not found.', undefined, 'not-found');
  }

  // Security: check delete rule
  const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:delete`, c.req);
  if (!serviceKeyBypass) {
    const auth = c.get('auth') as AuthContext | null;
    const resource = buildMetadata(existing);
    checkStorageRule(bucketConfig.access?.delete, auth, resource, 'delete', bucketName, release);
  }

  // Plugin blocking storage hooks (beforeDelete)
  const auth = c.get('auth') as AuthContext | null;
  const fileMeta = buildMetadata(existing);
  await executeBlockingStorageHooks('beforeDelete', { ...fileMeta, bucket: bucketName }, auth, c.env, getWorkerUrl(c.req.url, c.env));

  // beforeDelete hook — blocking, throw to reject
  const hooks = getStorageHooks(c.env, bucketName);
  if (hooks?.beforeDelete) {
    const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
    try {
      await hooks.beforeDelete(auth, fileMeta, hookCtx);
    } catch (error) {
      throw normalizeStorageHookError(error, 'beforeDelete');
    }
  }

  await getObjectStorage(c.env).delete(fullKey);

  // afterDelete hook — fire-and-forget (config-level)
  if (hooks?.afterDelete) {
    const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
    requireRequestBackground(c).waitUntil(
      Promise.resolve(hooks.afterDelete(auth, fileMeta, hookCtx)).catch((err) => {
        console.error('[FlareBase] afterDelete hook error:', err);
      }),
    );
  }

  // afterDelete — plugin-registered storage hooks (metadata only, non-blocking)
  executeStorageHooks('afterDelete', { ...fileMeta, bucket: bucketName }, auth, requireRequestBackground(c), c.env, getWorkerUrl(c.req.url, c.env));

  return c.json({ ok: true });
};


export function registerStorageObjectIoRoutes(storage: RelaxedInstance<HonoEnv>): void {
  storage.openapi(downloadFile, handleDownloadFile);

  // ─── List ───

  const listFiles = createRoute({
    operationId: 'listFiles',
    method: 'get',
    path: '/{bucket}',
    tags: ['client'],
    summary: 'List files in bucket',
    request: {
      params: z.object({ bucket: z.string() }),
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(listFiles, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    // Security: check read rule (list = read)
    const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:read`, c.req);
    if (!serviceKeyBypass) {
      const auth = c.get('auth') as AuthContext | null;
      checkStorageRule(bucketConfig.access?.read, auth, null, 'read', bucketName, release);
    }

    const prefix = c.req.query('prefix') || '';
    const cursor = c.req.query('cursor') || undefined;
    const limit = parseStorageListInteger(c.req.query('limit'), 'storage limit', 100);
    const offset = parseStorageListInteger(c.req.query('offset'), 'storage offset', 0);

    const fullPrefix = r2Key(bucketName, prefix);
    const listed = await listStorageObjects(getObjectStorage(c.env), {
      prefix: fullPrefix,
      cursor,
      limit,
      offset,
    });

    const files = listed.objects.map(obj => buildMetadata(obj));

    return c.json({
      files,
      cursor: listed.truncated ? listed.cursor : null,
      truncated: listed.truncated,
    });
  });


  storage.openapi(deleteFile, handleDeleteFile);

  // ─── Batch Delete ───

  const deleteBatch = createRoute({
    operationId: 'deleteBatch',
    method: 'post',
    path: '/{bucket}/delete-batch',
    tags: ['client'],
    summary: 'Batch delete files',
    request: {
      params: z.object({ bucket: z.string() }),
      body: { content: { 'application/json': { schema: z.object({ keys: z.array(z.string()) }) } }, required: true },
    },
    responses: {
      200: { description: 'Success', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  storage.openapi(deleteBatch, async (c) => {
    const bucketName = c.req.param('bucket')!;
    const { bucketConfig, release } = getBucketConfig(c.env, bucketName);

    const body = await c.req.json<{ keys: string[] }>();
    if (!body.keys || !Array.isArray(body.keys) || body.keys.length === 0) {
      throw new FlareBaseError(400, 'Missing required field: keys (non-empty array).', undefined, 'validation-failed');
    }
    if (body.keys.length > 100) {
      throw new FlareBaseError(400, 'Maximum 100 keys per batch delete request.', undefined, 'validation-failed');
    }

    const serviceKeyBypass = checkServiceKey(c.env, c.req.header('X-FlareBase-Service-Key'), `storage:bucket:${bucketName}:delete`, c.req);
    const auth = c.get('auth') as AuthContext | null;
    const hooks = getStorageHooks(c.env, bucketName);

    const deleted: string[] = [];
    const failed: Array<{ key: string; error: string }> = [];

    for (const key of body.keys) {
      try {
        validateStorageKey(key);
        const fullKey = r2Key(bucketName, key);
        const existing = await getStoredObject(getObjectStorage(c.env), fullKey);
        if (!existing) {
          failed.push({ key, error: 'File not found.' });
          continue;
        }

        if (!serviceKeyBypass) {
          const resource = buildMetadata(existing);
          checkStorageRule(bucketConfig.access?.delete, auth, resource, 'delete', bucketName, release);
        }

        // Plugin blocking storage hooks (beforeDelete — batch)
        const fileMeta = buildMetadata(existing);
        await executeBlockingStorageHooks('beforeDelete', { ...fileMeta, bucket: bucketName }, auth, c.env, getWorkerUrl(c.req.url, c.env));

        // beforeDelete hook — blocking, throw to reject
        if (hooks?.beforeDelete) {
          const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
          try {
            await hooks.beforeDelete(auth, fileMeta, hookCtx);
          } catch (error) {
            throw normalizeStorageHookError(error, 'beforeDelete');
          }
        }

        await getObjectStorage(c.env).delete(fullKey);
        deleted.push(key);

        // afterDelete hook — fire-and-forget (config-level)
        if (hooks?.afterDelete) {
          const hookCtx = buildStorageHookCtx(c.env, requireRequestBackground(c), getWorkerUrl(c.req.url, c.env));
          requireRequestBackground(c).waitUntil(
            Promise.resolve(hooks.afterDelete(auth, fileMeta, hookCtx)).catch((err) => {
              console.error('[FlareBase] afterDelete hook error (batch):', err);
            }),
          );
        }

        // afterDelete — plugin-registered storage hooks (per-file, non-blocking)
        executeStorageHooks('afterDelete', { ...fileMeta, bucket: bucketName }, auth, requireRequestBackground(c), c.env, getWorkerUrl(c.req.url, c.env));
      } catch (e) {
        const msg = e instanceof FlareBaseError
          ? e.message
          : 'Delete failed with an unexpected storage error. Check worker logs for details.';
        failed.push({ key, error: msg });
      }
    }

    return c.json({ deleted, failed });
  });
}
