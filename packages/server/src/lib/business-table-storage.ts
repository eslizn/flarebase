import { createD1TableStorage } from './cloudflare/database/d1-database.js';
import type { BusinessTableStorage } from './cloudflare/database/table-operations.js';
import { FlareBaseError, type TableConfig } from '@flarebase/shared';
import type { Env } from '../types.js';
import { createTableStorageStub } from './table-do-transport.js';

export function resolveBusinessTableStorage(
  env: Env,
  tables: Record<string, TableConfig>,
  name: string,
): BusinessTableStorage {
  if (!Object.hasOwn(tables, name)) throw new FlareBaseError(404, `Table '${name}' not found.`);
  if (tables[name].storage === 'do') {
    if (!env.TABLE_STORAGE) throw new FlareBaseError(503, 'DO table storage binding is unavailable.');
    return createTableStorageStub(env.TABLE_STORAGE, name);
  }
  if (!env.DB) throw new FlareBaseError(500, 'DB D1 binding is not available in the environment.');
  return createD1TableStorage(env.DB, tables);
}
