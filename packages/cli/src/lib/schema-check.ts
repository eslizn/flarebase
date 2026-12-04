/**
 * Schema Destructive Change Detection — Build-time snapshot diff.
 *
 * Compares the current config schema against a saved snapshot to detect
 * destructive changes (column delete, rename, type change) and forces
 * deployment to stop until those changes are addressed by migrations.
 */

import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SchemaField, TableConfig } from '@flarebase/shared';
import { raiseCliError } from './agent-contract.js';

// ─── Types ───

export interface SnapshotTableEntry {
  storage?: TableConfig['storage'];
  schema: Record<string, Pick<SchemaField, 'type' | 'primaryKey'>>;
  latestMigrationVersion: number;
}

export interface SchemaSnapshot {
  version: 3 | 4;
  tables: Record<string, SnapshotTableEntry>;
}

export interface DestructiveChange {
  table: string;
  column?: string;
  type: 'column_deleted' | 'column_type_changed' | 'table_deleted' | 'storage_changed';
  detail: string;
}

// ─── Auto-Fields (mirrors server AUTO_FIELDS —) ───

const AUTO_FIELDS: Record<string, Pick<SchemaField, 'type' | 'primaryKey'>> = {
  id: { type: 'string', primaryKey: true },
  createdAt: { type: 'datetime' },
  updatedAt: { type: 'datetime' },
};

// ─── Snapshot Build ───

/**
 * Build effective schema for snapshot purposes.
 * Mirrors server's buildEffectiveSchema() but only extracts type/primaryKey for diffing.
 * Accepts loosely-typed schema from parsed JSON config.
 */
function buildSnapshotSchema(
  userSchema?: Record<string, unknown>,
): Record<string, Pick<SchemaField, 'type' | 'primaryKey'>> {
  const effective: SnapshotTableEntry['schema'] = Object.create(null);

  // Inject auto-fields (disabled by `false`, type override blocked by §1a)
  for (const [name, field] of Object.entries(AUTO_FIELDS)) {
    if (userSchema?.[name] === false) continue;
    effective[name] = { ...field };
  }

  // Add user-defined fields
  if (userSchema) {
    for (const [name, field] of Object.entries(userSchema)) {
      if (Object.hasOwn(AUTO_FIELDS, name)) continue;
      if (field === false) continue;
      if (typeof field === 'object' && field !== null && 'type' in field) {
        const f = field as { type: string; primaryKey?: boolean };
        effective[name] = { type: f.type as SchemaField['type'], ...(f.primaryKey ? { primaryKey: true } : {}) };
      }
    }
  }

  return effective;
}

interface SnapshotTableConfig {
  storage?: TableConfig['storage'];
  schema?: Record<string, unknown>;
  migrations?: ReadonlyArray<{ version: number }>;
}

/** Build the schema lock for the complete primary table catalog. */
export function buildSnapshot(tables: Record<string, SnapshotTableConfig>): SchemaSnapshot {
  const mixed = Object.values(tables).some(table => table.storage === 'do');
  return {
    version: mixed ? 4 : 3,
    tables: Object.fromEntries(Object.entries(tables).map(([name, config]) => [
      name,
      {
        ...(mixed ? { storage: config.storage ?? 'd1' } : {}),
        schema: buildSnapshotSchema(config.schema),
        latestMigrationVersion: Math.max(0, ...(config.migrations ?? []).map(migration => migration.version)),
      },
    ])),
  };
}

// ─── Snapshot I/O ───

const SNAPSHOT_FILENAME = 'flarebase-schema.lock.json';
const FIELD_TYPES = new Set(['string', 'text', 'number', 'boolean', 'datetime', 'json']);

export function getSnapshotPath(projectDir: string): string {
  return resolve(projectDir, SNAPSHOT_FILENAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSnapshot(snapshot: unknown): asserts snapshot is SchemaSnapshot {
  if (!isRecord(snapshot) || (snapshot.version !== 3 && snapshot.version !== 4) || !isRecord(snapshot.tables)
    || Object.keys(snapshot).some(key => key !== 'version' && key !== 'tables')) {
    throw new Error('The schema lock is not a version 3 primary database snapshot or a version 4 mixed snapshot.');
  }
  for (const table of Object.values(snapshot.tables)) {
    if (!isRecord(table) || !isRecord(table.schema)
      || (snapshot.version === 3 ? Object.hasOwn(table, 'storage') : (table.storage !== 'd1' && table.storage !== 'do'))
      || typeof table.latestMigrationVersion !== 'number'
      || !Number.isSafeInteger(table.latestMigrationVersion) || table.latestMigrationVersion < 0
      || Object.values(table.schema).some(field => !isRecord(field) || typeof field.type !== 'string'
        || !FIELD_TYPES.has(field.type) || (field.primaryKey !== undefined && typeof field.primaryKey !== 'boolean'))) {
      throw new Error('The primary schema lock contains invalid table metadata.');
    }
  }
}

export function loadSnapshot(projectDir: string): SchemaSnapshot | null {
  const path = getSnapshotPath(projectDir);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) throw new Error('The schema lock must be a regular file.');
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    throw new Error('The schema lock cannot be read as JSON.');
  }
  validateSnapshot(snapshot);
  return snapshot;
}

export function saveSnapshot(projectDir: string, snapshot: SchemaSnapshot): void {
  validateSnapshot(snapshot);
  const path = getSnapshotPath(projectDir);
  const staged = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staged, JSON.stringify(snapshot, null, 2) + '\n', { encoding: 'utf-8', flag: 'wx' });
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

// ─── Destructive Change Detection ───

export function detectDestructiveChanges(saved: SchemaSnapshot, current: SchemaSnapshot): DestructiveChange[] {
  const changes: DestructiveChange[] = [];
  for (const [table, savedTable] of Object.entries(saved.tables)) {
    if (!Object.hasOwn(current.tables, table)) {
      changes.push({ table, type: 'table_deleted', detail: `Table '${table}' removed` });
      continue;
    }
    const currentTable = current.tables[table];
    if ((savedTable.storage ?? 'd1') !== (currentTable.storage ?? 'd1')) {
      changes.push({
        table, type: 'storage_changed',
        detail: `Table '${table}' storage: ${savedTable.storage ?? 'd1'} → ${currentTable.storage ?? 'd1'}`,
      });
    }
    for (const [column, savedColumn] of Object.entries(savedTable.schema)) {
      if (!Object.hasOwn(currentTable.schema, column)) {
        changes.push({ table, column, type: 'column_deleted', detail: `Column '${table}.${column}' removed` });
      } else {
        const currentColumn = currentTable.schema[column];
        if (savedColumn.type !== currentColumn.type) {
          changes.push({
            table, column, type: 'column_type_changed',
            detail: `Column '${table}.${column}' type: ${savedColumn.type} → ${currentColumn.type}`,
          });
        }
      }
    }
  }
  return changes;
}

/** A new migration can only cover changes to its own still-configured table. */
export function filterAutoPassChanges(
  changes: DestructiveChange[],
  saved: SchemaSnapshot,
  current: SchemaSnapshot,
): DestructiveChange[] {
  return changes.filter(({ table, type }) =>
    type === 'storage_changed' || !Object.hasOwn(saved.tables, table) || !Object.hasOwn(current.tables, table)
    || current.tables[table].latestMigrationVersion <= saved.tables[table].latestMigrationVersion);
}

/** Refuse both previews and deploys when a remote migration is required. */
export function handleDestructiveChanges(changes: DestructiveChange[]): never {
  const migrations = new Map<string, DestructiveChange[]>();
  for (const change of changes) {
    const table = migrations.get(change.table) ?? [];
    table.push(change);
    migrations.set(change.table, table);
  }
  const guidance = [...migrations].map(([table, pending]) => ({
    table,
    hint: pending.some(change => change.type === 'storage_changed')
      ? 'Keep the existing storage backend; SQL migrations do not transfer data between D1 and Durable Objects.'
      : pending.some(change => change.type === 'table_deleted')
      ? 'Keep the table in the catalog until its data retention and removal are planned.'
      : `Review and add SQLite migration SQL to database.tables.${table}.migrations.`,
  }));
  raiseCliError({
    code: 'destructive_schema_migration_required',
    field: 'ifDestructive',
    message: 'Deployment stopped: changes to the primary DB require a migration.',
    hint: 'Add migrations for the reported tables and rerun deploy. No database was reset.',
    details: { changes, guidance },
  });
}
