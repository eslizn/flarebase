import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { configureTableStorageWrangler, TABLE_STORAGE_MIGRATION_TAG } from '../src/lib/deploy-shared.js';
import { loadTableStorageMigrationOrder, persistTableStorageMigrationOrder, verifyStagedMigrationBase } from '../src/lib/table-storage-migrations.js';
import { readLocalWranglerConfig } from '../src/lib/wrangler.js';

let root: string;
let file: string;
const target = { accountId: 'a'.repeat(32), workerName: 'tables-example', workerId: 'b'.repeat(32) };
const original = `name = "${target.workerName}"
main = "worker.ts"

[durable_objects]
bindings = [
  { name = "CUSTOM", class_name = "CustomDO" }, # preserve
]

[[migrations]]
tag = "existing"
new_sqlite_classes = ["CustomDO"]

[[d1_databases]]
binding = "DB"
database_name = "primary"
database_id = "local"
`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flarebase-table-storage-config-'));
  file = join(root, 'wrangler.toml');
  mkdirSync(join(root, '.flarebase'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('keeps a custom DO and D1, and appends the managed SQLite migration once', () => {
  writeFileSync(file, original);
  expect(configureTableStorageWrangler(file)).toEqual(['existing', TABLE_STORAGE_MIGRATION_TAG]);
  const { rawConfig } = readLocalWranglerConfig(file);
  expect(rawConfig.durable_objects.bindings).toEqual([
    { name: 'CUSTOM', class_name: 'CustomDO' },
    { name: 'TABLE_STORAGE', class_name: 'TableStorageDO' },
  ]);
  expect(rawConfig.migrations).toEqual([
    { tag: 'existing', new_sqlite_classes: ['CustomDO'] },
    { tag: TABLE_STORAGE_MIGRATION_TAG, new_sqlite_classes: ['TableStorageDO'] },
  ]);
  expect(rawConfig.d1_databases).toHaveLength(1);
  expect(() => verifyStagedMigrationBase(file, 'existing')).not.toThrow();
  expect(() => verifyStagedMigrationBase(file, 'deleted-tag')).toThrow(/published Worker migration tag/);
});

it('reuses a written prefix after an unknown upload and appends new user tags after it', () => {
  writeFileSync(file, original);
  configureTableStorageWrangler(file);
  persistTableStorageMigrationOrder(root, target, file);
  expect(() => persistTableStorageMigrationOrder(root, { ...target, workerId: 'c'.repeat(32) }, file))
    .toThrow(/different Cloudflare Worker/);
  const tags = loadTableStorageMigrationOrder(root, target.workerName)?.tags;

  writeFileSync(file, original + '\n[[migrations]]\ntag = "user-later"\nnew_sqlite_classes = ["LaterDO"]\n');
  expect(configureTableStorageWrangler(file, tags)).toEqual(['existing', TABLE_STORAGE_MIGRATION_TAG, 'user-later']);
  persistTableStorageMigrationOrder(root, target, file);
  const actual = readLocalWranglerConfig(file).rawConfig.migrations;
  expect(actual?.at(-1)).toMatchObject({ tag: 'user-later', new_sqlite_classes: ['LaterDO'] });

  writeFileSync(file, original);
  expect(() => configureTableStorageWrangler(file, loadTableStorageMigrationOrder(root, target.workerName)?.tags))
    .toThrow(/unchanged prefix/);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it('rejects a conflicting reserved binding without rewriting the file', () => {
  const bad = original.replace('name = "CUSTOM"', 'name = "TABLE_STORAGE"');
  writeFileSync(file, bad);
  expect(() => configureTableStorageWrangler(file)).toThrow(/framework-owned/);
  expect(readFileSync(file, 'utf8')).toBe(bad);
});

it('refuses to switch a table or rename a DO table in an already recorded local dev slot', async () => {
  const { claimPrimaryD1State, planLocalTableStorage } = await import('../src/lib/local-d1-state.js');
  const slot = join(root, '.flarebase', 'state');
  claimPrimaryD1State(root, slot);
  planLocalTableStorage(root, slot, { orders: {}, jobs: { storage: 'do' } })();
  expect(() => planLocalTableStorage(root, slot, { orders: { storage: 'do' }, jobs: { storage: 'do' } }))
    .toThrow(/storage identity of table 'orders'/);
  expect(() => planLocalTableStorage(root, slot, { orders: {}, renamed: { storage: 'do' } }))
    .toThrow(/storage identity of table 'jobs'/);
  expect(() => planLocalTableStorage(root, slot, { orders: {}, jobs: { storage: 'do' } })()).not.toThrow();
});

it('retires only the destroyed Worker’s migration order so a new identity can deploy', async () => {
  const { planMigrationOrderCleanup } = await import('../src/lib/table-storage-migrations.js');
  writeFileSync(file, original);
  configureTableStorageWrangler(file);
  persistTableStorageMigrationOrder(root, target, file);
  const next = { ...target, workerId: 'c'.repeat(32) };
  expect(() => planMigrationOrderCleanup(root, next)).toThrow(/different Cloudflare Worker/);
  const cleanup = planMigrationOrderCleanup(root, target);
  expect(loadTableStorageMigrationOrder(root, target.workerName)?.workerId).toBe(target.workerId);
  cleanup();
  expect(loadTableStorageMigrationOrder(root, target.workerName)).toBeNull();
  persistTableStorageMigrationOrder(root, next, file);
  expect(loadTableStorageMigrationOrder(root, target.workerName)?.workerId).toBe(next.workerId);
});

it('manages ActorDO alone and preserves migration prefix ordering when combining TableStorageDO and ActorDO', async () => {
  const { ACTORS_MIGRATION_TAG, configureManagedDoWrangler } = await import('../src/lib/deploy-shared.js');

  // 1. Actors-only deployment injects ACTORS without TABLE_STORAGE
  writeFileSync(file, original);
  expect(configureManagedDoWrangler(file, { actors: true })).toEqual(['existing', ACTORS_MIGRATION_TAG]);
  const actorsOnly = readLocalWranglerConfig(file).rawConfig;
  expect(actorsOnly.durable_objects.bindings).toEqual([
    { name: 'CUSTOM', class_name: 'CustomDO' },
    { name: 'ACTORS', class_name: 'ActorDO' },
  ]);
  expect(actorsOnly.migrations).toEqual([
    { tag: 'existing', new_sqlite_classes: ['CustomDO'] },
    { tag: ACTORS_MIGRATION_TAG, new_sqlite_classes: ['ActorDO'] },
  ]);
  persistTableStorageMigrationOrder(root, target, file);
  const afterActorsTags = loadTableStorageMigrationOrder(root, target.workerName)?.tags;
  expect(afterActorsTags).toEqual(['existing', ACTORS_MIGRATION_TAG]);

  // 2. Later adding DO tables keeps ACTORS tag prefix intact and appends TABLE_STORAGE tag
  writeFileSync(file, original);
  expect(configureManagedDoWrangler(file, { tableStorage: true, actors: true }, afterActorsTags))
    .toEqual(['existing', ACTORS_MIGRATION_TAG, TABLE_STORAGE_MIGRATION_TAG]);
  const combined = readLocalWranglerConfig(file).rawConfig;
  expect(combined.durable_objects.bindings).toEqual([
    { name: 'CUSTOM', class_name: 'CustomDO' },
    { name: 'TABLE_STORAGE', class_name: 'TableStorageDO' },
    { name: 'ACTORS', class_name: 'ActorDO' },
  ]);
  expect(combined.migrations.map((m: { tag: string }) => m.tag)).toEqual([
    'existing',
    ACTORS_MIGRATION_TAG,
    TABLE_STORAGE_MIGRATION_TAG,
  ]);
  persistTableStorageMigrationOrder(root, target, file);
  expect(loadTableStorageMigrationOrder(root, target.workerName)?.tags).toEqual([
    'existing',
    ACTORS_MIGRATION_TAG,
    TABLE_STORAGE_MIGRATION_TAG,
  ]);

  // 3. Conflicting ACTORS binding is rejected without modifying wrangler.toml
  const badActors = original.replace('name = "CUSTOM"', 'name = "ACTORS"');
  writeFileSync(file, badActors);
  expect(() => configureManagedDoWrangler(file, { actors: true })).toThrow(/framework-owned/);
  expect(readFileSync(file, 'utf8')).toBe(badActors);
});
