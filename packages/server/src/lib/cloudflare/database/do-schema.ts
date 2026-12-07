import { explicitColumnTargets, indexesForFieldConstraints, INDEX_DEFINITIONS_SQL, planConfiguredIndexes } from './schema-upgrade.js';
import type { DatabaseCatalog } from './table-operations.js';
import type { DurableSqlDatabase } from './do-database.js';
import { identifier } from './record-statements.js';
import { buildSqliteFtsArtifactQuery, inspectSqliteFtsArtifacts } from './query-engine.js';
import {
  META_TABLE_DDL, buildEffectiveSchema, computeSchemaHashSync, computeSQLiteFtsSignature,
  generateFTS5RebuildDDLs, generateSQLiteAddColumnDDLs, generateTableDDL,
  getDeclaredSQLiteForeignKeys, normalizeSQLiteForeignKeyRows, planSQLiteFieldUniqueIndex,
  resolveTableIndexes, sqliteForeignKeysMatch, type SQLiteIndexState,
} from './schema.js';

function inspectIndexes(db: DurableSqlDatabase, target: string): SQLiteIndexState[] {
  return db.execute(`PRAGMA index_list(${target})`).map(row => ({
    name: String(row.name),
    unique: Number(row.unique) === 1,
    origin: String(row.origin ?? ''),
    partial: Number(row.partial) === 1,
    columns: db.execute(`PRAGMA index_info(${identifier(String(row.name))})`)
      .sort((left, right) => Number(left.seqno) - Number(right.seqno))
      .map(column => String(column.name)),
  }));
}

/** Run entirely inside the object-local transaction, including indexes and schema metadata. */
export function initializeDurableSqlTable(
  db: DurableSqlDatabase,
  table: string,
  config: DatabaseCatalog[string],
): void {
  db.execute(META_TABLE_DDL);
  const getMeta = (key: string) => db.execute('SELECT "value" FROM "_meta" WHERE "key" = ?', [key])[0]?.value;
  const setMeta = (key: string, value: string) => {
    db.execute('INSERT INTO "_meta" ("key","value") VALUES (?,?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"', [key, value]);
  };
  const target = identifier(table);
  const versionKey = `migration_version:${table}`;
  const hashKey = `schemaHash:${table}`;
  const ftsKey = `fts_signature:${table}`;
  const desiredFts = config.fts?.length ? computeSQLiteFtsSignature(config.fts) : undefined;
  const physical = db.execute(`PRAGMA table_info(${target})`);
  const migrations = [...(config.migrations ?? [])].sort((a, b) => a.version - b.version);
  if (!physical.length) {
    if (getMeta(hashKey)) throw new Error(`DO table '${table}' is missing from initialized storage.`);
    for (const ddl of generateTableDDL(table, config)) db.execute(ddl);
    if (desiredFts) setMeta(ftsKey, desiredFts);
    if (migrations.length) setMeta(versionKey, String(migrations[migrations.length - 1]!.version));
  } else {
    if (!getMeta(hashKey)) throw new Error(`DO table '${table}' exists without framework schema metadata.`);
    const version = Number(getMeta(versionKey) ?? 1);
    const pending = migrations.filter(migration => migration.version > version);
    const supplied = explicitColumnTargets(table, pending);
    const schema = buildEffectiveSchema(config.schema);
    const columns = new Set(physical.map(row => row.name));
    for (const [name, field] of Object.entries(schema)) {
      if (columns.has(name) || supplied.has(name.toLowerCase())) continue;
      const [ddl] = generateSQLiteAddColumnDDLs(table, name, field);
      db.execute(ddl);
    }
    for (const migration of pending) db.execute(migration.up);

    const actualFks = normalizeSQLiteForeignKeyRows(db.execute(`PRAGMA foreign_key_list(${target})`));
    if (!sqliteForeignKeysMatch(actualFks, getDeclaredSQLiteForeignKeys(config))) {
      throw new Error(`DO table '${table}' requires an explicit migration to change its foreign keys.`);
    }
    const configured = resolveTableIndexes(config);
    const indexes = indexesForFieldConstraints(table, configured, inspectIndexes(db, target));
    for (const [column, field] of Object.entries(schema)) {
      const plan = planSQLiteFieldUniqueIndex(table, column, Boolean(field.unique), indexes);
      if (plan.ddl) db.execute(plan.ddl);
    }
    if (configured.length) {
      for (const ddl of planConfiguredIndexes(table, configured, db.execute(INDEX_DEFINITIONS_SQL, [table]))) db.execute(ddl);
    }

    if (config.fts?.length && desiredFts) {
      const query = buildSqliteFtsArtifactQuery(table);
      const artifacts = db.execute(query.sql, query.params);
      const actual = artifacts.some(row => row.type === 'table' && row.name === `${table}_fts`)
        ? db.execute(`PRAGMA table_info(${identifier(`${table}_fts`)})`).map(row => String(row.name))
        : null;
      const inspection = inspectSqliteFtsArtifacts(table, config.fts, actual, artifacts);
      if (!inspection.rebuildSafe) throw new Error(`Reserved FTS artifact collision for '${table}'.`);
      if (!inspection.healthy || desiredFts !== getMeta(ftsKey)) {
        for (const ddl of generateFTS5RebuildDDLs(table, config.fts)) db.execute(ddl);
        setMeta(ftsKey, desiredFts);
      }
    }
    if (pending.length) setMeta(versionKey, String(pending[pending.length - 1]!.version));
  }
  setMeta(hashKey, computeSchemaHashSync(config));
}
