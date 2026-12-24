// ─── FTS5 DDL ───

/**
 * Generate FTS5 virtual table DDL with trigram tokenizer.
 * @param tableName Base table name
 * @param ftsFields Fields to index for full-text search
 */
export function generateFTS5DDL(
  tableName: string,
  ftsFields: string[],
): string {
  const ftsTableName = `${tableName}_fts`;
  const fields = ftsFields.map(esc).join(', ');
  const contentTable = tableName.replace(/'/g, "''");
  // content-sync with base table
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${esc(ftsTableName)} USING fts5(${fields}, content='${contentTable}', content_rowid='rowid', tokenize='trigram');`;
}

/**
 * Generate FTS5 triggers for auto-sync with base table.
 */
export function generateFTS5Triggers(
  tableName: string,
  ftsFields: string[],
): string[] {
  const ftsTableName = `${tableName}_fts`;
  const newFields = ftsFields.map(f => `new.${esc(f)}`).join(', ');
  const oldFields = ftsFields.map(f => `old.${esc(f)}`).join(', ');

  return [
    // INSERT trigger
    `CREATE TRIGGER IF NOT EXISTS ${esc(`${tableName}_ai`)} AFTER INSERT ON ${esc(tableName)} BEGIN
  INSERT INTO ${esc(ftsTableName)}(rowid, ${ftsFields.map(esc).join(', ')}) VALUES (new.rowid, ${newFields});
END;`,
    // DELETE trigger
    `CREATE TRIGGER IF NOT EXISTS ${esc(`${tableName}_ad`)} AFTER DELETE ON ${esc(tableName)} BEGIN
  INSERT INTO ${esc(ftsTableName)}(${esc(ftsTableName)}, rowid, ${ftsFields.map(esc).join(', ')}) VALUES ('delete', old.rowid, ${oldFields});
END;`,
    // UPDATE trigger
    `CREATE TRIGGER IF NOT EXISTS ${esc(`${tableName}_au`)} AFTER UPDATE ON ${esc(tableName)} BEGIN
  INSERT INTO ${esc(ftsTableName)}(${esc(ftsTableName)}, rowid, ${ftsFields.map(esc).join(', ')}) VALUES ('delete', old.rowid, ${oldFields});
  INSERT INTO ${esc(ftsTableName)}(rowid, ${ftsFields.map(esc).join(', ')}) VALUES (new.rowid, ${newFields});
END;`,
  ];
}

const SQLITE_FTS_DEFINITION_VERSION = 'fts5-trigram-v1';

/** Persistent signature includes field order because highlight indexes use it. */
export function computeSQLiteFtsSignature(ftsFields: string[]): string {
  return `${SQLITE_FTS_DEFINITION_VERSION}:${JSON.stringify(ftsFields)}`;
}

/**
 * Replace an incomplete or field-drifted external-content FTS definition and
 * rebuild it from the authoritative base table.
 */
export function generateFTS5RebuildDDLs(
  tableName: string,
  ftsFields: string[],
): string[] {
  const ftsTableName = `${tableName}_fts`;
  return [
    `DROP TRIGGER IF EXISTS ${esc(`${tableName}_ai`)};`,
    `DROP TRIGGER IF EXISTS ${esc(`${tableName}_ad`)};`,
    `DROP TRIGGER IF EXISTS ${esc(`${tableName}_au`)};`,
    `DROP TABLE IF EXISTS ${esc(ftsTableName)};`,
    generateFTS5DDL(tableName, ftsFields),
    ...generateFTS5Triggers(tableName, ftsFields),
    `INSERT INTO ${esc(ftsTableName)}(${esc(ftsTableName)}) VALUES ('rebuild');`,
  ];
}

function esc(name: string): string {
  // Double-quote escaping for SQLite identifiers
  return `"${name.replace(/"/g, '""')}"`;
}
