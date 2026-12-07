import { DurableObject } from 'cloudflare:workers';
import { createDurableTableStorage } from '../lib/cloudflare/database/do-database.js';
import { DatabaseWriteConflict, type BusinessTableStorage } from '../lib/cloudflare/database/table-operations.js';
import { resolveDatabaseTables } from '@flarebase/shared';
import type { Env } from '../types.js';
import { normalizeDatabaseError } from '../lib/errors.js';
import { parseConfig } from '../lib/runtime-config.js';
import { ensureServerStartup } from '../lib/runtime-startup.js';
import { executeTableObjectCommand, tableObjectName, type TableObjectCommand } from '../lib/table-do-transport.js';

export class TableStorageDO extends DurableObject<Env> {
  private port?: BusinessTableStorage;

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/operation') {
      return Response.json({ message: 'Unknown table storage operation.' }, { status: 404 });
    }
    const command = await request.json<TableObjectCommand>().catch(() => null);
    if (!command || typeof command.table !== 'string' || typeof command.method !== 'string' || !Array.isArray(command.args)) {
      return Response.json({ message: 'Invalid table storage request.' }, { status: 400 });
    }

    try {
      await ensureServerStartup();
      const tables = resolveDatabaseTables(parseConfig(this.env));
      if (!Object.hasOwn(tables, command.table) || tables[command.table].storage !== 'do'
        || this.env.TABLE_STORAGE?.idFromName(tableObjectName(command.table)).toString() !== this.ctx.id.toString()) {
        return Response.json({ message: 'Unknown business table.' }, { status: 404 });
      }

      const { storage } = this.ctx;
      this.port ??= createDurableTableStorage({
        execute: (sql, params = []) => storage.sql.exec(sql, ...params).toArray(),
        transaction: callback => storage.transactionSync(callback),
      }, command.table, tables[command.table]);
      await this.port.schema.ensureReady();
      const value = await executeTableObjectCommand(this.port, command);
      return Response.json({ value: value ?? null });
    } catch (error) {
      if (error instanceof DatabaseWriteConflict) return Response.json({ conflict: true }, { status: 409 });
      const known = normalizeDatabaseError(error);
      if (known) return Response.json({ message: known.message }, { status: known.status });
      console.error('DO table operation failed', command.table, command.method, error);
      return Response.json({ message: 'DO table storage is unavailable.' }, { status: 500 });
    }
  }
}
