import { DatabaseWriteConflict, type DatabaseCatalog, type BusinessTableStorage, type DatabaseRecord } from './table-operations.js';
import { createD1TableSchema } from './d1-schema-init.js';
import { createD1DatabaseQueries } from './database-query.js';
import { createD1ResponseCursorStore } from './response-cursor-store.js';
import { deleteStatement, identifier, importStatement, insertStatement, updateStatement } from './record-statements.js';
export { createDurableTableStorage, type DurableSqlDatabase } from './do-database.js';

export interface D1RecordStatement {
  bind(...values: unknown[]): D1RecordStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

/** The portion of the D1 binding required for record operations. */
export interface D1RecordBinding {
  prepare(sql: string): D1RecordStatement;
  batch<T>(statements: D1RecordStatement[]): Promise<Array<{ results: T[] }>>;
}

const batchGuard = '_flarebase_batch_guard';
const rejectBatch = `INSERT INTO "${batchGuard}" ("assertion") SELECT NULL WHERE`;
const initializedBatchGuardDbs = new WeakSet<D1RecordBinding>();

function batchConflict(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current !== 'object') break;
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === 'string' && message.includes(`NOT NULL constraint failed: ${batchGuard}.assertion`)) return true;
    current = cause;
  }
  return false;
}

function isMissingBatchGuardTableError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current !== 'object') break;
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === 'string' && /no such table/i.test(message) && message.includes(batchGuard)) return true;
    current = cause;
  }
  return false;
}

/** Adapt a D1 binding without exposing arbitrary SQL to port consumers. */
export function createD1TableStorage(db: D1RecordBinding, businessTables: DatabaseCatalog): BusinessTableStorage {
  const allowed = new Map(Object.entries(businessTables).filter(([, table]) => table.storage !== 'do'));
  const definition = (table: string) => {
    const config = allowed.get(table);
    if (!config) throw new Error(`Unknown business table '${table}'.`);
    return config;
  };
  const tableIdentifier = (table: string) => {
    definition(table);
    return identifier(table);
  };

  return {
    capabilities: { search: true, relations: true },
    schema: createD1TableSchema(db, Object.fromEntries(allowed)),
    responseCursors: createD1ResponseCursorStore(db),
    ...createD1DatabaseQueries(db, definition),
    async readRecordsByField(table, field, values) {
      const target = tableIdentifier(table);
      if (!values.length) return [];
      if (values.length > 100) throw new Error('Too many values for one D1 statement.');
      const { results } = await db.prepare(
        `SELECT * FROM ${target} WHERE ${identifier(field)} IN (${values.map(() => '?').join(', ')})`,
      ).bind(...values).all<DatabaseRecord>();
      return results;
    },
    async importRecords(table, values, upsert) {
      const target = tableIdentifier(table);
      if (!values.length) return;
      const statements = values.map((row) => {
        const { sql, params } = importStatement(target, row, upsert);
        return db.prepare(sql).bind(...params);
      });
      await db.batch(statements);
    },
    async readRecord(table, id) {
      return db.prepare(`SELECT * FROM ${tableIdentifier(table)} WHERE "id" = ?`)
        .bind(id)
        .first<DatabaseRecord>();
    },
    async readRecords(table, ids) {
      const target = tableIdentifier(table);
      if (!ids.length) return [];
      if (ids.length > 100) throw new Error('Too many record IDs for one D1 statement.');
      const { results } = await db.prepare(`SELECT * FROM ${target} WHERE "id" IN (${ids.map(() => '?').join(', ')})`)
        .bind(...ids).all<DatabaseRecord>();
      return results;
    },
    async insertRecord(table, values) {
      const { sql, params } = insertStatement(tableIdentifier(table), values);
      const row = await db.prepare(sql).bind(...params).first<DatabaseRecord>();
      if (!row) throw new Error(`D1 did not return a committed row for '${table}'.`);
      return row;
    },
    async updateRecord(table, id, expected, patch) {
      const target = tableIdentifier(table);
      if (expected.id !== id) return null;
      const { sql, params } = updateStatement(target, id, expected, patch);
      return db.prepare(sql).bind(...params).first<DatabaseRecord>();
    },
    async deleteRecord(table, id, expected) {
      const target = tableIdentifier(table);
      if (expected.id !== id) return null;
      const { sql, params } = deleteStatement(target, id, expected);
      return db.prepare(sql).bind(...params).first<DatabaseRecord>();
    },
    async commitBatch(table, mutations) {
      const target = tableIdentifier(table);
      if (!mutations.length) return [];

      const buildBatchStatements = (includeGuardInit: boolean) => {
        const statements: D1RecordStatement[] = includeGuardInit
          ? [db.prepare(`CREATE TABLE IF NOT EXISTS "${batchGuard}" ("assertion" INTEGER NOT NULL)`).bind()]
          : [];
        const resultIndexes: number[] = [];
        for (const op of mutations) {
          if (op.kind !== 'insert' && op.expected.id !== op.id) throw new DatabaseWriteConflict();
          const prepared = op.kind === 'insert' ? insertStatement(target, op.values)
            : op.kind === 'delete' ? deleteStatement(target, op.id, op.expected)
              : updateStatement(target, op.id, op.expected, op.patch);
          const writes = !('writes' in prepared) || prepared.writes;
          if ('guard' in prepared && !prepared.writes && op.kind === 'update') {
            statements.push(db.prepare(`${rejectBatch} NOT EXISTS (SELECT 1 FROM ${target} WHERE ${prepared.guard.where})`)
              .bind(op.id, ...prepared.guard.params));
          }
          resultIndexes.push(statements.length);
          statements.push(db.prepare(prepared.sql).bind(...prepared.params));
          if (writes) {
            // A guarded write affecting zero rows is not a SQLite error on its own.
            statements.push(db.prepare(`${rejectBatch} changes() <> 1`).bind());
          }
        }
        return { statements, resultIndexes };
      };

      const execute = async (includeGuardInit: boolean) => {
        const { statements, resultIndexes } = buildBatchStatements(includeGuardInit);
        const results = await db.batch<DatabaseRecord>(statements);
        initializedBatchGuardDbs.add(db);
        return resultIndexes.map((index) => {
          const row = results[index]?.results?.[0];
          if (!row) throw new Error('D1 did not return the committed batch row.');
          return row;
        });
      };

      const includeGuardInit = !initializedBatchGuardDbs.has(db);
      try {
        return await execute(includeGuardInit);
      } catch (error) {
        if (!includeGuardInit && isMissingBatchGuardTableError(error)) {
          initializedBatchGuardDbs.delete(db);
          try {
            return await execute(true);
          } catch (retryError) {
            if (batchConflict(retryError)) throw new DatabaseWriteConflict();
            throw retryError;
          }
        }
        if (batchConflict(error)) throw new DatabaseWriteConflict();
        throw error;
      }
    },
  };
}
