import { explicitColumnTargets, indexesForFieldConstraints, INDEX_DEFINITIONS_SQL, planConfiguredIndexes } from './schema-upgrade.js';
/**
 * D1 lazy schema initializer.
 *
 * Initializes Cloudflare D1 (SQLite):
 * 1. Creates _meta table if not exists
 * 2. For each table: compute schema hash, compare with stored hash
 * 3. If new: CREATE TABLE + indexes + FTS5
 * 4. If changed: ADD COLUMN for new fields (non-destructive)
 * 5. Stores schema hash in _meta
 *
 * Cached by the D1 binding in the Worker.
 */
import { FlareBaseError, type MigrationConfig } from '@flarebase/shared';
import {
  META_TABLE_DDL,
  generateTableDDL,
  generateSQLiteAddColumnDDLs,
  computeSQLiteFtsSignature,
  generateFTS5RebuildDDLs,
  generateIndexDDL,
  resolveTableIndexes,
  buildEffectiveSchema,
  computeSchemaHashSync,
  generateSQLiteForeignKeyRebuildDDLs,
  getDeclaredSQLiteForeignKeys,
  normalizeSQLiteForeignKeyRows,
  planSQLiteFieldUniqueIndex,
  sqliteForeignKeysMatch,
  sqliteUniqueDuplicateError,
  type SQLiteIndexState,
  type SQLiteSchemaArtifact,
} from './schema.js';
import {
  buildSqliteFtsArtifactQuery,
  inspectSqliteFtsArtifacts,
} from './query-engine.js';
import type { DatabaseCatalog, TableSchema } from './table-operations.js';
import type { D1RecordBinding, D1RecordStatement } from './d1-database.js';

/**
 * Catalog fingerprints already reconciled by this isolate, keyed by D1 binding.
 *
 * Only completed results are cached. Never cache an in-flight initialization
 * `Promise`: it owns D1 I/O created inside the first request's context, and
 * Cloudflare Workers reject any other concurrent request that awaits it
 * ("Cannot perform I/O on behalf of a different request").
 */
let initializedCatalogs = new WeakMap<D1RecordBinding, string>();

/** `_meta` key holding the fingerprint of the last fully reconciled catalog. */
const CATALOG_FINGERPRINT_META_KEY = 'schemaCatalog:v1';

export function createD1TableSchema(db: D1RecordBinding, tables: DatabaseCatalog): TableSchema {
  return {
    ensureReady: () => ensureD1Schema(db, tables),
    findReferencingTable(table) {
      const name = table.toLowerCase();
      return Object.entries(tables).find(([, config]) =>
        config.storage !== 'do' && getDeclaredSQLiteForeignKeys(config).some(ref => ref.table.toLowerCase() === name),
      )?.[0];
    },
    async renameTable(table, target, { rollback = false } = {}) {
      if (!Object.hasOwn(tables, table) || tables[table].storage === 'do') throw new FlareBaseError(404, 'Only a configured D1 table can be renamed.');
      const [from, to] = rollback ? [target, table] : [table, target];
      return renamePrimaryD1Table(db, from, to, tables[table]);
    },
  };
}

/**
 * Apply the configured business schema once per primary D1 binding.
 *
 * A warm database costs one `_meta` read: after every table has been
 * reconciled, the catalog fingerprint is stored and compared on later cold
 * starts. Any change to schema, indexes, FTS fields or migrations (or a
 * database lacking the marker, e.g. written by an older runtime) falls back to
 * the full state-based reconciliation below.
 *
 * Concurrent cold callers each reconcile in their own request context; every
 * step is idempotent, and a failed run caches nothing.
 */
export async function ensureD1Schema(db: D1RecordBinding, tables: DatabaseCatalog): Promise<void> {
  const entries = Object.entries(tables).filter(([, config]) => config.storage !== 'do');
  const fingerprint = await computeD1CatalogFingerprint(entries);
  if (initializedCatalogs.get(db) === fingerprint) return;

  if (await getD1CatalogFingerprint(db) === fingerprint) {
    initializedCatalogs.set(db, fingerprint);
    return;
  }

  // Run outside db.batch(): SQLite treats PRAGMA foreign_keys as a no-op inside transactions.
  await Promise.all([
    db.prepare(META_TABLE_DDL).run(),
    db.prepare('PRAGMA foreign_keys = ON;').run(),
  ]);
  const snapshot = entries.length > 0
    ? await loadD1CatalogSnapshot(db, entries.map(([name]) => name))
    : undefined;
  for (const [tableName, config] of entries) await initD1Table(db, tableName, config, snapshot);
  await setD1Meta(db, CATALOG_FINGERPRINT_META_KEY, fingerprint);
  initializedCatalogs.set(db, fingerprint);
}

interface D1CatalogSnapshot {
  meta: Map<string, string>;
  existingTables: Set<string>;
  columnsByTable: Map<string, Set<string>>;
  indexesByTable: Map<string, SQLiteIndexState[]>;
  foreignKeysByTable: Map<string, Record<string, unknown>[]>;
  indexDefinitionsByTable: Map<string, Array<{ name?: unknown; sql?: unknown }>>;
}

// Keep each IN (...) list safely under D1's 100-bind-parameter ceiling.
const D1_SNAPSHOT_TABLE_CHUNK_SIZE = 90;

/** Load _meta and physical schema state for all configured D1 tables in one batch. */
async function loadD1CatalogSnapshot(
  db: D1RecordBinding,
  tableNames: readonly string[],
): Promise<D1CatalogSnapshot> {
  const meta = new Map<string, string>();
  const existingTables = new Set<string>();
  const columnsByTable = new Map<string, Set<string>>();
  const indexesByTable = new Map<string, SQLiteIndexState[]>();
  const foreignKeysByTable = new Map<string, Record<string, unknown>[]>();
  const indexDefinitionsByTable = new Map<string, Array<{ name?: unknown; sql?: unknown }>>();

  const chunks: string[][] = [];
  for (let offset = 0; offset < tableNames.length; offset += D1_SNAPSHOT_TABLE_CHUNK_SIZE) {
    chunks.push(tableNames.slice(offset, offset + D1_SNAPSHOT_TABLE_CHUNK_SIZE));
  }

  const statements: D1RecordStatement[] = [
    db.prepare('SELECT "key", "value" FROM "_meta"'),
  ];
  for (const chunk of chunks) {
    const placeholders = chunk.map(() => '?').join(', ');
    statements.push(
      db.prepare(
        'SELECT t."name" AS "tableName", c."name" AS "name" '
        + 'FROM "sqlite_master" AS t '
        + 'JOIN pragma_table_info(t."name") AS c '
        + `WHERE t."type" = 'table' AND t."name" IN (${placeholders})`,
      ).bind(...chunk),
      db.prepare(
        'SELECT t."name" AS "tableName", il."name" AS "indexName", il."unique" AS "unique", '
        + 'il."origin" AS "origin", il."partial" AS "partial", '
        + 'ii."seqno" AS "seqno", ii."name" AS "columnName" '
        + 'FROM "sqlite_master" AS t '
        + 'JOIN pragma_index_list(t."name") AS il '
        + 'LEFT JOIN pragma_index_info(il."name") AS ii ON 1 = 1 '
        + `WHERE t."type" = 'table' AND t."name" IN (${placeholders})`,
      ).bind(...chunk),
      db.prepare(
        'SELECT t."name" AS "tableName", fk."from", fk."table", fk."to", '
        + 'fk."on_update", fk."on_delete", fk."match" '
        + 'FROM "sqlite_master" AS t '
        + 'JOIN pragma_foreign_key_list(t."name") AS fk '
        + `WHERE t."type" = 'table' AND t."name" IN (${placeholders})`,
      ).bind(...chunk),
      db.prepare(
        'SELECT "tbl_name" AS "tableName", "name", "sql" '
        + 'FROM "sqlite_master" '
        + `WHERE "type" = 'index' AND "tbl_name" IN (${placeholders})`,
      ).bind(...chunk),
    );
  }

  const results = await db.batch<Record<string, unknown>>(statements);
  for (const row of results[0]?.results ?? []) {
    if (typeof row.key === 'string' && typeof row.value === 'string') {
      meta.set(row.key, row.value);
    }
  }

  const indexGroups = new Map<string, Map<string, {
    name: string;
    unique: boolean;
    origin: string;
    partial: boolean;
    columns: Array<{ seqno: number; name: string }>;
  }>>();

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const base = 1 + chunkIndex * 4;
    for (const row of results[base]?.results ?? []) {
      const tableName = row.tableName as string;
      const colName = row.name as string;
      if (!tableName || !colName) continue;
      existingTables.add(tableName);
      let cols = columnsByTable.get(tableName);
      if (!cols) {
        cols = new Set();
        columnsByTable.set(tableName, cols);
      }
      cols.add(colName);
    }

    for (const row of results[base + 1]?.results ?? []) {
      const tableName = row.tableName as string;
      const indexName = row.indexName as string;
      if (!tableName || !indexName) continue;
      let byIndex = indexGroups.get(tableName);
      if (!byIndex) {
        byIndex = new Map();
        indexGroups.set(tableName, byIndex);
      }
      let group = byIndex.get(indexName);
      if (!group) {
        group = {
          name: indexName,
          unique: Number(row.unique) === 1,
          origin: String(row.origin ?? ''),
          partial: Number(row.partial) === 1,
          columns: [],
        };
        byIndex.set(indexName, group);
      }
      if (typeof row.columnName === 'string' && row.columnName.length > 0) {
        group.columns.push({ seqno: Number(row.seqno), name: row.columnName });
      }
    }

    for (const row of results[base + 2]?.results ?? []) {
      const tableName = row.tableName as string;
      if (!tableName) continue;
      let list = foreignKeysByTable.get(tableName);
      if (!list) {
        list = [];
        foreignKeysByTable.set(tableName, list);
      }
      list.push(row);
    }

    for (const row of results[base + 3]?.results ?? []) {
      const tableName = row.tableName as string;
      if (!tableName) continue;
      let list = indexDefinitionsByTable.get(tableName);
      if (!list) {
        list = [];
        indexDefinitionsByTable.set(tableName, list);
      }
      list.push({ name: row.name, sql: row.sql });
    }
  }

  for (const [tableName, byIndex] of indexGroups) {
    indexesByTable.set(
      tableName,
      Array.from(byIndex.values(), (entry) => ({
        name: entry.name,
        unique: entry.unique,
        origin: entry.origin,
        partial: entry.partial,
        columns: entry.columns
          .sort((left, right) => left.seqno - right.seqno)
          .map((column) => column.name),
      })),
    );
  }

  return {
    meta,
    existingTables,
    columnsByTable,
    indexesByTable,
    foreignKeysByTable,
    indexDefinitionsByTable,
  };
}

/** Stable SHA-256 over everything that determines the physical D1 schema. */
async function computeD1CatalogFingerprint(
  entries: Array<[string, DatabaseCatalog[string]]>,
): Promise<string> {
  const sortKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]));
    }
    return value;
  };
  const catalog = entries
    .map(([name, config]) => [name, {
      schema: config.schema ?? {},
      indexes: config.indexes ?? [],
      fts: config.fts ?? [],
      migrations: (config.migrations ?? []).map(({ version, up }) => ({ version, up })),
    }] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(sortKeys(catalog))),
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Read the stored catalog fingerprint; a database without `_meta` has none. */
async function getD1CatalogFingerprint(db: D1RecordBinding): Promise<string | null> {
  try {
    return await getD1Meta(db, CATALOG_FINGERPRINT_META_KEY);
  } catch {
    // `_meta` does not exist yet: first-time initialization creates it.
    return null;
  }
}

/** Local schema editor only. The table, migration metadata and FTS move in one D1 batch. */
export async function renamePrimaryD1Table(
  db: D1RecordBinding,
  from: string,
  to: string,
  config: DatabaseCatalog[string],
): Promise<boolean> {
  const fts = config.fts ?? [];
  const namePattern = /^[a-z][a-z0-9_]*$/i;
  if (![from, to].every(name => namePattern.test(name) && !name.toLowerCase().startsWith('sqlite_'))) {
    throw new FlareBaseError(400, 'Invalid table name.');
  }
  const source = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").bind(from).first();
  if (!source) return false;
  const target = await db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ? COLLATE NOCASE').bind(to).first();
  if (target) throw new FlareBaseError(409, 'The target name already exists in SQLite.');

  const artifacts = async (table: string) => {
    const query = buildSqliteFtsArtifactQuery(table);
    return db.prepare(query.sql.replace('"name" IN', '"name" COLLATE NOCASE IN')).bind(...query.params).all();
  };
  const sourceArtifacts = await artifacts(from);
  const expectedNames = new Set(buildSqliteFtsArtifactQuery(from).params);
  if (sourceArtifacts.results.some(row => !expectedNames.has(String(row.name)))) {
    throw new FlareBaseError(409, 'SQLite contains a case-insensitive conflict with the source FTS names.');
  }
  const oldFts = await inspectD1FTSArtifacts(db, from, fts);
  if (!oldFts.rebuildSafe) throw new FlareBaseError(409, 'The source FTS artifacts cannot be renamed safely.');
  if (fts.length && (await artifacts(to)).results.length) {
    throw new FlareBaseError(409, 'The target FTS names are already in use.');
  }

  const operations = [
    db.prepare(`DROP TRIGGER IF EXISTS "${from}_ai"`),
    db.prepare(`DROP TRIGGER IF EXISTS "${from}_ad"`),
    db.prepare(`DROP TRIGGER IF EXISTS "${from}_au"`),
    db.prepare(`DROP TABLE IF EXISTS "${from}_fts"`),
    db.prepare(`ALTER TABLE "${from}" RENAME TO "${to}"`),
    db.prepare(META_TABLE_DDL),
  ];
  // SQLite retains index names on ALTER TABLE. Move only known generated
  // indexes so a later table reusing the old name receives its own constraints.
  const indexDefinitions = (name: string) => [
    ...generateIndexDDL(name, resolveTableIndexes(config)),
    ...Object.entries(buildEffectiveSchema(config.schema)).flatMap(([fieldName, field]) =>
      field.unique ? generateSQLiteAddColumnDDLs(name, fieldName, field).slice(1) : []),
  ];
  const normalizeIndexSql = (sql: string) => sql.replace(' IF NOT EXISTS', '').replace(/;$/, '');
  const indexName = (sql: string) => sql.match(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([^"]+)"/)?.[1];
  const nextIndexes = indexDefinitions(to);
  for (const [position, oldSql] of indexDefinitions(from).entries()) {
    const oldName = indexName(oldSql);
    const nextSql = nextIndexes[position];
    const nextName = nextSql && indexName(nextSql);
    if (!oldName || !nextName || !nextSql) throw new Error('Invalid generated index name.');
    const old = await db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND name = ?")
      .bind(from, oldName).first<{ sql: string | null }>();
    if (!old) continue;
    if (!old.sql || normalizeIndexSql(old.sql) !== normalizeIndexSql(oldSql)) {
      throw new FlareBaseError(409, 'A source index differs from its configured definition.');
    }
    const occupied = await db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ? COLLATE NOCASE').bind(nextName).first();
    if (occupied) throw new FlareBaseError(409, 'A target index name is already in use.');
    operations.push(db.prepare(normalizeIndexSql(nextSql)));
    operations.push(db.prepare(`DROP INDEX "${oldName.replace(/"/g, '""')}"`));
  }
  for (const key of ['schemaHash', 'migration_version']) {
    operations.push(db.prepare('UPDATE "_meta" SET "key" = ? WHERE "key" = ?').bind(`${key}:${to}`, `${key}:${from}`));
  }
  operations.push(db.prepare('DELETE FROM "_meta" WHERE "key" = ?').bind(`fts_signature:${from}`));
  // The renamed table set no longer matches the stored catalog fingerprint.
  operations.push(db.prepare('DELETE FROM "_meta" WHERE "key" = ?').bind(CATALOG_FINGERPRINT_META_KEY));
  if (fts.length) {
    // No target FTS objects exist; generate and populate from the renamed table.
    for (const ddl of generateFTS5RebuildDDLs(to, fts).slice(4)) operations.push(db.prepare(ddl));
    operations.push(prepareD1Meta(db, `fts_signature:${to}`, computeSQLiteFtsSignature(fts)));
  }
  await db.batch(operations);
  initializedCatalogs.delete(db);
  return true;
}

/**
 * Initialize or update a single D1 table.
 */
async function initD1Table(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
  snapshot?: D1CatalogSnapshot,
): Promise<void> {
  const currentHash = computeSchemaHashSync(config);

  // Check stored hash
  const storedHash = snapshot
    ? (snapshot.meta.get(`schemaHash:${tableName}`) ?? null)
    : await getD1Meta(db, `schemaHash:${tableName}`);

  if (storedHash === currentHash) {
    const pending = await getPendingD1Migrations(db, tableName, config, snapshot);
    if (pending.length > 0) {
      const rebuiltTable = await runD1ExistingTableUpgrade(
        db,
        tableName,
        config,
        pending,
        null,
        snapshot,
      );
      if (rebuiltTable) {
        await recordD1FtsSignatureAfterRebuild(db, tableName, config);
      } else {
        await ensureD1FTSAndIndexes(db, tableName, config);
      }
    } else {
      // Older runtimes could save this hash without materializing a UNIQUE
      // change on an existing column, so reconciliation remains state-based.
      const { rebuiltTable, mutated } = await handleD1SchemaUpdate(db, tableName, config, snapshot);
      if (rebuiltTable) {
        await recordD1FtsSignatureAfterRebuild(db, tableName, config);
      } else {
        await ensureD1FTSAndIndexes(db, tableName, config, mutated ? undefined : snapshot);
      }
    }
    return;
  }

  if (!storedHash) {
    if (config.fts?.length) {
      const inspection = await inspectD1FTSArtifacts(db, tableName, config.fts);
      assertD1FtsRebuildSafe(tableName, inspection.rebuildSafe);
    }
    // First time — create table + indexes + FTS5
    const ddls = generateTableDDL(tableName, config);
    const stmts = ddls.map(ddl => db.prepare(ddl));
    const tableAlreadyExisted = snapshot ? snapshot.existingTables.has(tableName) : true;
    if (!tableAlreadyExisted && !config.fts?.length) {
      if (config.migrations?.length) {
        const maxVersion = Math.max(...config.migrations.map((m: MigrationConfig) => m.version));
        stmts.push(prepareD1Meta(db, `migration_version:${tableName}`, String(maxVersion)));
      }
      stmts.push(prepareD1Meta(db, `schemaHash:${tableName}`, currentHash));
      if (stmts.length > 0) {
        await db.batch(stmts);
      }
      return;
    }

    if (stmts.length > 0) {
      await db.batch(stmts);
    }

    // Reconcile once more with a missing signature so a pre-existing base
    // table is backfilled instead of trusting idempotent CREATE statements.
    await ensureD1FTSAndIndexes(db, tableName, config);

    // Set initial migration version if migrations exist (skip running them —
    // fresh table already has the latest schema)
    if (config.migrations?.length) {
      const maxVersion = Math.max(...config.migrations.map((m: MigrationConfig) => m.version));
      await setD1Meta(db, `migration_version:${tableName}`, String(maxVersion));
    }
  } else {
    const pending = await getPendingD1Migrations(db, tableName, config, snapshot);
    if (pending.length > 0) {
      // D1 has no interactive transaction API. Build one bounded batch from a
      // single physical-schema snapshot so additive columns, pending data
      // migrations, final constraints, and both metadata writes commit or
      // roll back together in provider order.
      const rebuiltTable = await runD1ExistingTableUpgrade(
        db,
        tableName,
        config,
        pending,
        currentHash,
        snapshot,
      );
      if (rebuiltTable) {
        await recordD1FtsSignatureAfterRebuild(db, tableName, config);
      } else {
        await ensureD1FTSAndIndexes(db, tableName, config);
      }
      return;
    }

    const { rebuiltTable, mutated } = await handleD1SchemaUpdate(db, tableName, config, snapshot);
    if (rebuiltTable) {
      await recordD1FtsSignatureAfterRebuild(db, tableName, config);
    } else {
      await ensureD1FTSAndIndexes(db, tableName, config, mutated ? undefined : snapshot);
    }
  }

  // Store new hash
  await setD1Meta(db, `schemaHash:${tableName}`, currentHash);
}

/**
 * Non-destructive schema update: add columns and reconcile field-owned unique
 * indexes. Does NOT drop columns (data safety).
 */
async function handleD1SchemaUpdate(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
  snapshot?: D1CatalogSnapshot,
): Promise<{ rebuiltTable: boolean; mutated: boolean }> {
  const plan = await planD1SchemaUpdate(db, tableName, config, true, [], snapshot);
  const migrationDDLs = [...plan.additiveDDLs, ...plan.constraintDDLs];
  if (migrationDDLs.length > 0) {
    // D1 batches are transactional, so column and index reconciliation either
    // commits together or remains wholly retryable.
    await db.batch(migrationDDLs.map((ddl) => db.prepare(ddl)));
  }
  return {
    rebuiltTable: plan.rebuiltTable,
    mutated: migrationDDLs.length > 0,
  };
}

interface D1SchemaUpdatePlan {
  additiveDDLs: string[];
  constraintDDLs: string[];
  createdUniqueFields: string[];
  rebuiltTable: boolean;
}

async function planD1SchemaUpdate(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
  preflightUnique: boolean,
  pending: readonly MigrationConfig[] = [],
  snapshot?: D1CatalogSnapshot,
): Promise<D1SchemaUpdatePlan> {
  const escapedTableName = tableName.replace(/"/g, '""');

  // Get existing columns from snapshot or PRAGMA table_info
  const existingCols = snapshot
    ? new Set(snapshot.columnsByTable.get(tableName) ?? [])
    : new Set(
      ((await db.prepare(`PRAGMA table_info("${escapedTableName}")`).all()).results ?? [])
        .map((r: Record<string, unknown>) => r.name as string),
    );

  let existingIndexes: SQLiteIndexState[];
  if (snapshot) {
    existingIndexes = snapshot.indexesByTable.get(tableName) ?? [];
  } else {
    const indexResult = await db.prepare(`PRAGMA index_list("${escapedTableName}")`).all();
    const indexRows = (indexResult.results ?? []) as Record<string, unknown>[];
    // One round trip instead of one per index; D1 latency dominates cold starts.
    const indexInfos = await Promise.all(indexRows.map((row) => {
      const escapedIndexName = (row.name as string).replace(/"/g, '""');
      return db.prepare(`PRAGMA index_info("${escapedIndexName}")`).all();
    }));
    existingIndexes = indexRows.map((row, position) => ({
      name: row.name as string,
      unique: Number(row.unique) === 1,
      origin: String(row.origin ?? ''),
      partial: Number(row.partial) === 1,
      columns: ((indexInfos[position]!.results ?? []) as Record<string, unknown>[])
        .sort((left, right) => Number(left.seqno) - Number(right.seqno))
        .map((column) => column.name as string),
    }));
  }

  const rawForeignKeys = snapshot
    ? (snapshot.foreignKeysByTable.get(tableName) ?? [])
    : ((await db.prepare(`PRAGMA foreign_key_list("${escapedTableName}")`).all()).results ?? []) as Record<string, unknown>[];
  const actualForeignKeys = normalizeSQLiteForeignKeyRows(rawForeignKeys);
  const desiredForeignKeys = getDeclaredSQLiteForeignKeys(config);
  const rebuiltTable = !sqliteForeignKeysMatch(actualForeignKeys, desiredForeignKeys);

  // Build effective schema with auto-fields
  const effectiveSchema = buildEffectiveSchema(config.schema);

  const additiveDDLs: string[] = [];
  const constraintDDLs: string[] = [];
  const createdUniqueFields: string[] = [];
  const supplied = explicitColumnTargets(tableName, pending);
  const fieldIndexes = indexesForFieldConstraints(tableName, resolveTableIndexes(config), existingIndexes);
  for (const [colName, field] of Object.entries(effectiveSchema)) {
    if (!existingCols.has(colName)) {
      const [addColumnDDL] = generateSQLiteAddColumnDDLs(tableName, colName, field);
      if (!supplied.has(colName.toLowerCase())) additiveDDLs.push(addColumnDDL);
      if (field.unique) {
        const uniquePlan = planSQLiteFieldUniqueIndex(
          tableName,
          colName,
          true,
          fieldIndexes,
        );
        if (uniquePlan.ddl) {
          if (!rebuiltTable) constraintDDLs.push(uniquePlan.ddl);
          createdUniqueFields.push(colName);
        }
      }
      continue;
    }

    const plan = planSQLiteFieldUniqueIndex(
      tableName,
      colName,
      !!field.unique,
      fieldIndexes,
    );
    if (plan.action === 'create' && preflightUnique) {
      const escapedColName = colName.replace(/"/g, '""');
      const duplicate = await db.prepare(
        `SELECT 1 AS "duplicate" FROM "${escapedTableName}" `
        + `WHERE "${escapedColName}" IS NOT NULL `
        + `GROUP BY "${escapedColName}" HAVING COUNT(*) > 1 LIMIT 1`,
      ).first();
      if (duplicate) {
        throw sqliteUniqueDuplicateError(tableName, colName);
      }
    }
    if (plan.ddl && !rebuiltTable) {
      constraintDDLs.push(plan.ddl);
      if (plan.action === 'create') createdUniqueFields.push(colName);
    } else if (plan.action === 'create') {
      createdUniqueFields.push(colName);
    }
  }

  if (rebuiltTable) {
    const inventoryResult = await db
      .prepare(
        'SELECT \'artifact\' AS "kind", "type", "name", "sql", '
        + 'NULL AS "childTable", NULL AS "childColumn" FROM "sqlite_master" '
        + 'WHERE "tbl_name" = ? AND "type" IN (\'index\', \'trigger\') '
        + 'UNION ALL '
        + 'SELECT \'inbound\' AS "kind", NULL AS "type", NULL AS "name", '
        + 'NULL AS "sql", child."name" AS "childTable", '
        + 'fk."from" AS "childColumn" FROM "sqlite_master" AS child '
        + 'JOIN pragma_foreign_key_list(child."name") AS fk '
        + 'WHERE child."type" = \'table\' AND child."name" <> ? AND fk."table" = ? '
        + 'ORDER BY "kind", "name", "childTable", "childColumn"',
      )
      .bind(tableName, tableName, tableName)
      .all();
    const inventoryRows = (inventoryResult.results ?? []) as Record<string, unknown>[];
    const artifacts = inventoryRows
      .filter((row) => row.kind === 'artifact')
      .map((row): SQLiteSchemaArtifact => ({
        type: row.type as SQLiteSchemaArtifact['type'],
        name: String(row.name ?? ''),
        sql: row.sql === null || row.sql === undefined ? null : String(row.sql),
      }));
    constraintDDLs.push(...generateSQLiteForeignKeyRebuildDDLs(
      tableName,
      config,
      {
        columns: [...existingCols],
        indexes: existingIndexes,
        artifacts,
        inboundForeignKeys: inventoryRows
          .filter((row) => row.kind === 'inbound')
          .map((row) => ({
            childTable: String(row.childTable ?? ''),
            childColumn: String(row.childColumn ?? ''),
          })),
      },
    ));
  }

  return { additiveDDLs, constraintDDLs, createdUniqueFields, rebuiltTable };
}

async function configuredIndexDDLs(
  db: D1RecordBinding,
  table: string,
  indexes: ReturnType<typeof resolveTableIndexes>,
  snapshot?: D1CatalogSnapshot,
): Promise<string[]> {
  const rows = snapshot
    ? (snapshot.indexDefinitionsByTable.get(table) ?? [])
    : ((await db.prepare(INDEX_DEFINITIONS_SQL).bind(table).all()).results ?? []);
  return planConfiguredIndexes(table, indexes, rows);
}

/**
 * Ensure FTS5 and indexes are up-to-date after schema changes.
 */
async function ensureD1FTSAndIndexes(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
  snapshot?: D1CatalogSnapshot,
): Promise<void> {
  const stmts: D1RecordStatement[] = [];

  // Re-apply indexes (CREATE IF NOT EXISTS is idempotent)
  const indexes = resolveTableIndexes(config);
  if (indexes.length > 0) {
    const indexDDLs = await configuredIndexDDLs(db, tableName, indexes, snapshot);
    for (const ddl of indexDDLs) {
      stmts.push(db.prepare(ddl));
    }
  }

  // Reconcile the complete FTS definition. CREATE IF NOT EXISTS cannot repair
  // a virtual table or triggers whose configured field list has changed.
  if (config.fts?.length) {
    const inspection = await inspectD1FTSArtifacts(db, tableName, config.fts);
    assertD1FtsRebuildSafe(tableName, inspection.rebuildSafe);
    const desiredSignature = computeSQLiteFtsSignature(config.fts);
    const storedSignature = snapshot
      ? (snapshot.meta.get(`fts_signature:${tableName}`) ?? null)
      : await getD1Meta(db, `fts_signature:${tableName}`);

    if (!inspection.healthy || storedSignature !== desiredSignature) {
      for (const ddl of generateFTS5RebuildDDLs(tableName, config.fts)) {
        stmts.push(db.prepare(ddl));
      }
      // The signature is deliberately the final statement in the same D1
      // batch, so metadata can never get ahead of a failed rebuild/backfill.
      stmts.push(prepareD1Meta(db, `fts_signature:${tableName}`, desiredSignature));
    }
  }

  if (stmts.length > 0) {
    await db.batch(stmts);
  }
}

async function inspectD1FTSArtifacts(
  db: D1RecordBinding,
  tableName: string,
  desiredFields: readonly string[],
): Promise<ReturnType<typeof inspectSqliteFtsArtifacts>> {
  const artifactQuery = buildSqliteFtsArtifactQuery(tableName);
  const artifactResult = await db.prepare(artifactQuery.sql)
    .bind(...artifactQuery.params)
    .all();
  const artifactRows = (artifactResult.results ?? []) as Array<Record<string, unknown>>;
  const ftsTableRows = artifactRows.filter((row) => (
    row.name === `${tableName}_fts` && row.type === 'table'
  ));
  let actualFields: string[] | null = null;
  if (ftsTableRows.length === 1) {
    const escapedFtsTable = `${tableName}_fts`.replace(/"/g, '""');
    const fieldRows = await db.prepare(`PRAGMA table_info("${escapedFtsTable}")`).all();
    actualFields = ((fieldRows.results ?? []) as Array<Record<string, unknown>>)
      .sort((left, right) => Number(left.cid) - Number(right.cid))
      .map((row) => String(row.name));
  }
  return inspectSqliteFtsArtifacts(tableName, desiredFields, actualFields, artifactRows);
}

function assertD1FtsRebuildSafe(tableName: string, rebuildSafe: boolean): void {
  if (rebuildSafe) return;
  throw new Error(
    `SQLite FTS artifact collision for '${tableName}': reserved-name objects are not `
    + 'owned by the configured table; refusing destructive repair.',
  );
}

async function recordD1FtsSignatureAfterRebuild(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
): Promise<void> {
  if (!config.fts?.length) return;
  await setD1Meta(
    db,
    `fts_signature:${tableName}`,
    computeSQLiteFtsSignature(config.fts),
  );
}

// ─── Migration Engine ───

async function getPendingD1Migrations(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
  snapshot?: D1CatalogSnapshot,
): Promise<MigrationConfig[]> {
  if (!config.migrations?.length) return [];

  const versionKey = `migration_version:${tableName}`;
  const currentVersionStr = snapshot
    ? (snapshot.meta.get(versionKey) ?? null)
    : await getD1Meta(db, versionKey);
  const currentVersion = parseInt(currentVersionStr || '1', 10);

  return config.migrations
    .filter((m: MigrationConfig) => m.version > currentVersion)
    .sort((a: MigrationConfig, b: MigrationConfig) => a.version - b.version);
}

/**
 * Commit an existing-table D1 upgrade as one ordered provider batch.
 * Migrations intentionally precede all target UNIQUE/config indexes.
 */
async function runD1ExistingTableUpgrade(
  db: D1RecordBinding,
  tableName: string,
  config: DatabaseCatalog[string],
  pending: MigrationConfig[],
  nextSchemaHash: string | null,
  snapshot?: D1CatalogSnapshot,
): Promise<boolean> {
  const plan = await planD1SchemaUpdate(db, tableName, config, false, pending, snapshot);
  const statements: D1RecordStatement[] = [];

  for (const ddl of plan.additiveDDLs) {
    statements.push(db.prepare(ddl));
  }
  for (const migration of pending) {
    statements.push(db.prepare(migration.up));
  }
  for (const ddl of plan.constraintDDLs) {
    statements.push(db.prepare(ddl));
  }
  const indexes = resolveTableIndexes(config);
  if (!plan.rebuiltTable && indexes.length > 0) {
    for (const ddl of await configuredIndexDDLs(db, tableName, indexes, snapshot)) {
      statements.push(db.prepare(ddl));
    }
  }
  for (const migration of pending) {
    statements.push(prepareD1Meta(
      db,
      `migration_version:${tableName}`,
      String(migration.version),
    ));
  }
  if (nextSchemaHash !== null) {
    statements.push(prepareD1Meta(db, `schemaHash:${tableName}`, nextSchemaHash));
  }

  try {
    if (statements.length > 0) {
      await db.batch(statements);
    }
  } catch (err) {
    if (
      plan.createdUniqueFields.length > 0
      && /unique constraint|is not unique/i.test((err as Error).message)
    ) {
      throw sqliteUniqueDuplicateError(tableName, plan.createdUniqueFields[0]!);
    }
    const firstVersion = pending[0]?.version;
    const lastVersion = pending[pending.length - 1]?.version;
    const versionLabel = firstVersion === lastVersion
      ? `v${firstVersion}`
      : `v${firstVersion}-v${lastVersion}`;
    console.error(`D1 Migration ${versionLabel} failed for ${tableName}:`, err);
    throw new Error(`D1 Migration ${versionLabel} failed: ${(err as Error).message}`, { cause: err });
  }
  return plan.rebuiltTable;
}

// ─── _meta Helpers ───

async function getD1Meta(
  db: D1RecordBinding,
  key: string,
): Promise<string | null> {
  const row = await db.prepare('SELECT "value" FROM "_meta" WHERE "key" = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function setD1Meta(
  db: D1RecordBinding,
  key: string,
  value: string,
): Promise<void> {
  await db.prepare(
    'INSERT INTO "_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = ?',
  ).bind(key, value, value).run();
}

function prepareD1Meta(
  db: D1RecordBinding,
  key: string,
  value: string,
): D1RecordStatement {
  return db.prepare(
    'INSERT INTO "_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = ?',
  ).bind(key, value, value);
}

/** Reset initialized state (for testing). */
export function _resetD1SchemaCache(): void {
  initializedCatalogs = new WeakMap();
}
