import { createR2Storage as cloudflareStorage } from './cloudflare/r2-storage.js';
import type { ObjectStorage } from './cloudflare/r2-types.js';
import type { Env } from '../types.js';

export function getObjectStorage(env: Pick<Env, 'STORAGE'>): ObjectStorage {
  return cloudflareStorage(env.STORAGE);
}
