/**
 * Storage Routes — R2 File Storage API (M7, M17)
 *
 * Endpoints (GET routes ordered by registration priority):
 *   POST   /api/storage/{bucket}/upload                    — File upload
 *   GET    /api/storage/{bucket}/{key}/metadata             — Get metadata
 *   PATCH  /api/storage/{bucket}/{key}/metadata             — Update metadata
 *   HEAD   /api/storage/{bucket}/{key}                      — Check file exists
 *   GET    /api/storage/{bucket}/uploads/{uploadId}/parts   — Get uploaded parts (M17 resume)
 *   GET    /api/storage/{bucket}/{key}                      — Download file (catch-all — LAST)
 *   GET    /api/storage/{bucket}                            — List files
 *   DELETE /api/storage/{bucket}/{key}                      — Delete file
 *   POST   /api/storage/{bucket}/delete-batch               — Batch delete files
 *   POST   /api/storage/{bucket}/signed-url                 — Create signed download URL
 *   POST   /api/storage/{bucket}/signed-urls                — Batch create signed download URLs
 *   POST   /api/storage/{bucket}/signed-upload-url          — Create signed upload URL
 *   POST   /api/storage/{bucket}/multipart/create           — Start multipart upload
 *   POST   /api/storage/{bucket}/multipart/upload-part      — Upload a part
 *   POST   /api/storage/{bucket}/multipart/complete         — Complete multipart upload
 *   POST   /api/storage/{bucket}/multipart/abort            — Abort multipart upload
 *
 * ⚠️ Route order matters: specific sub-paths (metadata, uploads/parts) must be
 *    registered BEFORE the /{key} catch-all to avoid route shadowing.
 *
 * Security: Bucket-level rules (read, write, delete) from config.storage.buckets.
 * Default deny when no rules are defined.
 */

import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { zodDefaultHook } from '../lib/schemas.js';
import { getCatchAllTail } from './storage/shared.js';
import { registerStorageUploadRoutes } from './storage/upload.js';
import {
  handleCheckFileExists,
  handleGetFileMetadata,
  handleUpdateFileMetadata,
  registerStorageMetadataRoutes,
} from './storage/object-metadata.js';
import {
  registerStorageMultipartResumeRoute,
  registerStorageMultipartRoutes,
} from './storage/multipart.js';
import {
  handleDeleteFile,
  handleDownloadFile,
  registerStorageObjectIoRoutes,
} from './storage/object-io.js';
import { registerStorageSignedUrlRoutes } from './storage/signed-urls.js';

export {
  createSignedToken,
  createSignedUploadToken,
  parseDurationMs,
  parseDuration,
} from './storage/signed-tokens.js';
export {
  validateStorageKey,
  partTrackingKey,
  partTrackingPartKey,
  PART_TRACKING_TTL,
} from './storage/shared.js';

const storage = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

// Register routes in exact priority order (specific sub-paths before /{bucket}/{key}).
registerStorageUploadRoutes(storage);
registerStorageMetadataRoutes(storage);
registerStorageMultipartResumeRoute(storage);
registerStorageObjectIoRoutes(storage);
registerStorageSignedUrlRoutes(storage);
registerStorageMultipartRoutes(storage);

// ─── Subdirectory Key Catch-all Routes ───
// OpenAPI /{bucket}/{key} params only match a single path segment.
// These raw Hono routes use :key{.+} to handle multi-segment keys
// (e.g., "folder/file.txt"). Registered AFTER OpenAPI routes so
// single-segment keys still hit the OpenAPI-registered handlers first.
// Metadata catch-alls cannot rely on `:key{.+}/metadata` in Hono because the
// regexp consumes the suffix into `key`. Use wildcard tail parsing instead.
storage.on('GET', '/:bucket/*', async (c) => {
  const bucketName = c.req.param('bucket')!;
  const tail = getCatchAllTail(c, bucketName);
  if (tail?.endsWith('/metadata')) {
    return handleGetFileMetadata(c);
  }
  return handleDownloadFile(c);
});
storage.on('PATCH', '/:bucket/*', async (c) => {
  const bucketName = c.req.param('bucket')!;
  const tail = getCatchAllTail(c, bucketName);
  if (tail?.endsWith('/metadata')) {
    return handleUpdateFileMetadata(c);
  }
  throw new FlareBaseError(404, 'Not found.', undefined, 'not-found');
});
storage.on('HEAD', '/:bucket/*', handleCheckFileExists);
storage.on('DELETE', '/:bucket/*', handleDeleteFile);

export { storage as storageRoute };
