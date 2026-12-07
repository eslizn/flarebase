import { DatabaseWriteConflict, type DatabaseCatalog, type BusinessTableStorage, type DatabaseRecord } from './table-operations.js';
import { FlareBaseError } from '@flarebase/shared';
import { createSQLiteDatabaseQueries } from './database-query.js';
import { deleteStatement, identifier, importStatement, insertStatement, updateStatement } from './record-statements.js';
import {
  createSqliteResponseCursorStore, SQLITE_RESPONSE_CURSOR_TABLE_DDL, SQLITE_RESPONSE_CURSOR_EXPIRY_INDEX_DDL,
} from './response-cursor-store.js';
import { initializeDurableSqlTable } from './do-schema.js';

/** Synchronous object-local SQLite operations; a transaction may not await external work. */
export interface DurableSqlDatabase {
  execute(sql: string, params?: readonly unknown[]): DatabaseRecord[];
  transaction<T>(callback: () => T): T;
}

/** The single-table adapter executed inside the object that owns the table. */
export function createDurableTableStorage(
  db: DurableSqlDatabase,
  tableName: string,
  config: DatabaseCatalog[string],
): BusinessTableStorage {
  const definition = (table: string) => {
    if (table !== tableName) throw new FlareBaseError(404, 'Unknown business table.');
    return config;
  };
  const tableIdentifier = (table: string) => {
    definition(table);
    return identifier(table);
  };
  const target = identifier(tableName);
  let ready = false;
  return {
    capabilities: { search: true, relations: false },
    schema: {
      async ensureReady() {
        if (!ready) {
          db.transaction(() => initializeDurableSqlTable(db, tableName, config));
          ready = true;
        }
      },
      findReferencingTable() { return undefined; },
      async renameTable() { throw new FlareBaseError(400, 'DO tables cannot be renamed.'); },
    },
    responseCursors: createSqliteResponseCursorStore(
      async (sql, params) => db.execute(sql, params),
      async () => db.transaction(() => {
        db.execute(SQLITE_RESPONSE_CURSOR_TABLE_DDL);
        db.execute(SQLITE_RESPONSE_CURSOR_EXPIRY_INDEX_DDL);
      }),
    ),
    ...createSQLiteDatabaseQueries(async (sql, params) => db.execute(sql, params), definition),
    async searchRelated() { throw new FlareBaseError(400, 'Related search requires D1 tables.'); },
    async readRecordsByField(table, field, values) {
      tableIdentifier(table);
      if (values.length > 100) throw new FlareBaseError(400, 'Too many lookup values.');
      return values.length ? db.execute(
        `SELECT * FROM ${target} WHERE ${identifier(field)} IN (${values.map(() => '?').join(', ')})`, values,
      ) : [];
    },
    async readEqualRecords(table, criteria, limit) {
      tableIdentifier(table);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new FlareBaseError(400, 'Exact selection limit must be 1–100.');
      const entries = Object.entries(criteria);
      const where = entries.length ? ` WHERE ${entries.map(([field]) => `${identifier(field)} = ?`).join(' AND ')}` : '';
      return db.execute(`SELECT * FROM ${target}${where} LIMIT ${limit}`, entries.map(([, value]) => value));
    },
    async readRecord(table, id) {
      tableIdentifier(table);
      return db.execute(`SELECT * FROM ${target} WHERE "id" = ?`, [id])[0] ?? null;
    },
    async readRecords(table, ids) {
      tableIdentifier(table);
      if (ids.length > 100) throw new FlareBaseError(400, 'Too many record IDs.');
      return ids.length ? db.execute(
        `SELECT * FROM ${target} WHERE "id" IN (${ids.map(() => '?').join(', ')})`, ids,
      ) : [];
    },
    async importRecords(table, values, upsert) {
      tableIdentifier(table);
      db.transaction(() => {
        for (const row of values) {
          const { sql, params } = importStatement(target, row, upsert);
          db.execute(sql, params);
        }
      });
    },
    async insertRecord(table, values) {
      tableIdentifier(table);
      const { sql, params } = insertStatement(target, values);
      const row = db.execute(sql, params)[0];
      if (!row) throw new Error(`Storage did not return an inserted row for '${table}'.`);
      return row;
    },
    async updateRecord(table, id, expected, patch) {
      tableIdentifier(table);
      if (expected.id !== id) return null;
      const { sql, params } = updateStatement(target, id, expected, patch);
      return db.execute(sql, params)[0] ?? null;
    },
    async deleteRecord(table, id, expected) {
      tableIdentifier(table);
      if (expected.id !== id) return null;
      const { sql, params } = deleteStatement(target, id, expected);
      return db.execute(sql, params)[0] ?? null;
    },
    async commitBatch(table, mutations) {
      tableIdentifier(table);
      return db.transaction(() => mutations.map(op => {
        if (op.kind !== 'insert' && op.expected.id !== op.id) throw new DatabaseWriteConflict();
        const { sql, params } = op.kind === 'insert' ? insertStatement(target, op.values)
          : op.kind === 'delete' ? deleteStatement(target, op.id, op.expected)
            : updateStatement(target, op.id, op.expected, op.patch);
        const row = db.execute(sql, params)[0];
        if (!row) throw new DatabaseWriteConflict();
        return row;
      }));
    },
  };
}
