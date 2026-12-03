import { DatabaseWriteConflict, type DatabaseCatalog, type DatabasePatch, type DatabasePort, type DatabaseRecord } from '@flarebase/ports';
import { createD1SchemaPort } from './d1-schema-init.js';
import { createD1DatabaseQueries } from './database-query.js';
import { createD1ResponseCursorStore } from './response-cursor-store.js';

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

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Reuse one numbered binding so snapshot comparisons do not use a parameter per column. */
function snapshotPredicate(expected: DatabaseRecord, firstParam: number) {
  const entries = Object.entries(expected).filter(([column]) => column !== 'id');
  return {
    where: [
      `"id" = ?${firstParam}`,
      ...entries.map(([column], i) => `${identifier(column)} COLLATE BINARY IS json_extract(?${firstParam + 1}, '$[${i}]')`),
    ].join(' AND '),
    params: entries.length ? [JSON.stringify(entries.map(([, value]) => value))] : [],
  };
}

function insertStatement(target: string, values: DatabaseRecord) {
  const columns = Object.keys(values);
  const write = columns.length
    ? `(${columns.map(identifier).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    : 'DEFAULT VALUES';
  return {
    sql: `INSERT INTO ${target} ${write} RETURNING *`,
    params: columns.map((column) => values[column] ?? null),
  };
}

function updateStatement(target: string, id: string, expected: DatabaseRecord, patch: DatabasePatch) {
  const params: unknown[] = [];
  const set = Object.entries(patch).filter(([column]) => column !== 'id').map(([column, change]) => {
    const field = identifier(column);
    switch (change.kind) {
      case 'unset': return `${field} = NULL`;
      case 'set': return `${field} = ?${params.push(change.value ?? null)}`;
      case 'increment': return `${field} = COALESCE(${field}, 0) + ?${params.push(change.value)}`;
    }
  });
  const guard = snapshotPredicate(expected, params.length + 1);
  return {
    sql: set.length
      ? `UPDATE ${target} SET ${set.join(', ')} WHERE ${guard.where} RETURNING *`
      : `SELECT * FROM ${target} WHERE ${guard.where}`,
    params: [...params, id, ...guard.params],
    writes: set.length > 0,
    guard,
  };
}

function deleteStatement(target: string, id: string, expected: DatabaseRecord) {
  const guard = snapshotPredicate(expected, 1);
  return { sql: `DELETE FROM ${target} WHERE ${guard.where} RETURNING *`, params: [id, ...guard.params] };
}

function batchConflict(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current !== 'object') break;
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === 'string' && message.includes(`NOT NULL constraint failed: ${batchGuard}.assertion`)) return true;
    current = cause;
  }
  return false;
}

/** Adapt a D1 binding without exposing arbitrary SQL to port consumers. */
export function createD1DatabasePort(db: D1RecordBinding, businessTables: DatabaseCatalog): DatabasePort {
  const allowed = new Map(Object.entries(businessTables));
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
    schema: createD1SchemaPort(db, Object.fromEntries(allowed)),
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
    async readEqualRecords(table, criteria, limit) {
      const target = tableIdentifier(table);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Exact selection limit must be 1–100.');
      const entries = Object.entries(criteria);
      const conditions = entries.map(([field]) => `${identifier(field)} = ?`);
      const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      const { results } = await db.prepare(`SELECT * FROM ${target}${where} LIMIT ${limit}`)
        .bind(...entries.map(([, value]) => value)).all<DatabaseRecord>();
      return results;
    },
    async importRecords(table, values, upsert) {
      const target = tableIdentifier(table);
      if (!values.length) return;
      const statements = values.map((row) => {
        const columns = Object.keys(row);
        const fields = columns.map(identifier).join(', ');
        const args = columns.map(() => '?').join(', ');
        let sql = `INSERT INTO ${target} (${fields}) VALUES (${args})`;
        if (upsert) {
          const assignments = columns.filter(field => field !== 'id' && field !== 'createdAt').map(field =>
            `${identifier(field)} = excluded.${identifier(field)}`);
          sql += assignments.length
            ? ` ON CONFLICT("id") DO UPDATE SET ${assignments.join(', ')}`
            : ' ON CONFLICT("id") DO NOTHING';
        }
        return db.prepare(sql).bind(...columns.map(column => row[column] ?? null));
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
      const statements = [
        db.prepare(`CREATE TABLE IF NOT EXISTS "${batchGuard}" ("assertion" INTEGER NOT NULL)`).bind(),
      ];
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
      try {
        const results = await db.batch<DatabaseRecord>(statements);
        return resultIndexes.map((index) => {
          const row = results[index]?.results?.[0];
          if (!row) throw new Error('D1 did not return the committed batch row.');
          return row;
        });
      } catch (error) {
        if (batchConflict(error)) throw new DatabaseWriteConflict();
        throw error;
      }
    },
  };
}
