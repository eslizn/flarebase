import { cloudflareStorage } from '@flarebase/platform-cloudflare';
import type { StoragePort } from '@flarebase/ports';
import type { Env } from '../types.js';

export function getStoragePort(env: Pick<Env, 'STORAGE'>): StoragePort {
  return cloudflareStorage(env.STORAGE);
}
