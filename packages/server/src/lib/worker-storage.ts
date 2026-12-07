import { FlareBaseError } from '@flarebase/shared';
import { createR2Storage as cloudflareStorage } from './cloudflare/r2-storage.js';
import type { ObjectStorage } from './cloudflare/r2-types.js';
import type { Env } from '../types.js';

export function getObjectStorage(env: Pick<Env, 'STORAGE'>): ObjectStorage {
  if (!env.STORAGE) {
    throw new FlareBaseError(
      503,
      'Storage binding is not configured.',
      undefined,
      'storage-not-configured',
    );
  }
  return cloudflareStorage(env.STORAGE);
}
