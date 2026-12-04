import { cloudflare } from '@flarebase/platform-cloudflare';
import type { DatabasePort } from '@flarebase/ports';
import { FlareBaseError, type TableConfig } from '@flarebase/shared';
import type { Env } from '../types.js';
import { createTableObjectPort } from './table-do-transport.js';

export function resolveBusinessTableStorage(
  env: Env,
  tables: Record<string, TableConfig>,
  name: string,
): DatabasePort {
  if (!Object.hasOwn(tables, name)) throw new FlareBaseError(404, `Table '${name}' not found.`);
  if (tables[name].storage === 'do') {
    if (!env.TABLE_STORAGE) throw new FlareBaseError(503, 'DO table storage binding is unavailable.');
    return createTableObjectPort(env.TABLE_STORAGE, name);
  }
  if (!env.DB) throw new FlareBaseError(500, 'DB D1 binding is not available in the environment.');
  return cloudflare({ DB: env.DB }, tables).database;
}
