import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  readProjectWranglerContext,
  resolveLocalDevBindings,
  resolveManagedD1DatabaseName,
  resolveProjectWorkerName,
  resolveProjectWorkerUrl,
  resolveProjectWranglerPath,
} from '../src/lib/project-runtime.js';
import { buildManagedD1DatabaseName } from '../src/lib/managed-resource-names.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `eb-project-runtime-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('resolveProjectWranglerPath', () => {
  it('prefers the project root wrangler.toml when present', () => {
    writeFileSync(join(tmpDir, 'wrangler.toml'), 'name = "root-worker"\n');
    mkdirSync(join(tmpDir, 'packages', 'server'), { recursive: true });
    writeFileSync(join(tmpDir, 'packages', 'server', 'wrangler.toml'), 'name = "server-worker"\n');

    expect(resolveProjectWranglerPath(tmpDir)).toBe(join(tmpDir, 'wrangler.toml'));
  });

  it('falls back to packages/server/wrangler.toml in monorepo setups', () => {
    mkdirSync(join(tmpDir, 'packages', 'server'), { recursive: true });
    writeFileSync(join(tmpDir, 'packages', 'server', 'wrangler.toml'), 'name = "server-worker"\n');

    expect(resolveProjectWranglerPath(tmpDir)).toBe(join(tmpDir, 'packages', 'server', 'wrangler.toml'));
  });
});

describe('project worker identity', () => {
  it('reads worker name and URL from wrangler.toml', () => {
    writeFileSync(join(tmpDir, 'wrangler.toml'), 'name = "flarebase"\n');

    expect(resolveProjectWorkerName(tmpDir)).toBe('flarebase');
    expect(resolveProjectWorkerUrl(tmpDir)).toBe('https://flarebase.workers.dev');
  });

  it('returns the wrangler directory for downstream wrangler commands', () => {
    mkdirSync(join(tmpDir, 'packages', 'server'), { recursive: true });
    writeFileSync(join(tmpDir, 'packages', 'server', 'wrangler.toml'), 'name = "server-worker"\n');

    expect(readProjectWranglerContext(tmpDir)).toMatchObject({
      path: join(tmpDir, 'packages', 'server', 'wrangler.toml'),
      dir: join(tmpDir, 'packages', 'server'),
      config: {
        workerName: 'server-worker',
      },
    });
  });
});

describe('resolveManagedD1DatabaseName', () => {
  it('prefers explicit wrangler D1 database names for internal bindings', () => {
    writeFileSync(
      join(tmpDir, 'wrangler.toml'),
      `
name = "flarebase"

[[d1_databases]]
binding = "DB"
database_name = "flarebase-auth"
database_id = "local"
`,
    );

    expect(resolveManagedD1DatabaseName(tmpDir, 'DB')).toBe('flarebase-auth');
  });

  it('only resolves the primary DB, even when Wrangler declares a legacy binding alongside it', () => {
    writeFileSync(join(tmpDir, 'wrangler.toml'), `
name = "flarebase"

[[d1_databases]]
binding = "DB_D1_QA"
database_name = "legacy-qa"
database_id = "local"
`);
    expect(resolveManagedD1DatabaseName(tmpDir, 'DB_D1_QA')).toBeNull();
    expect(resolveManagedD1DatabaseName(tmpDir, 'DB')).toBe(buildManagedD1DatabaseName('flarebase', 'primary'));
  });
});

describe('resolveLocalDevBindings', () => {
  it('produces exactly one local primary DB when the table catalog is empty or omitted', () => {
    const expected = [{ type: 'd1_database', name: 'primary', binding: 'DB', id: 'local' }];
    expect(resolveLocalDevBindings()).toEqual(expected);
    expect(resolveLocalDevBindings({ database: { tables: {} } })).toEqual(expected);
  });

  it.each([
    [{ databases: { shared: { provider: 'd1' } } }, 'databases'],
    [{ databases: { old: { provider: 'postgres' } }, database: {} }, 'databases'],
    [{ d1: { extra: { binding: 'EXTERNAL' } } }, 'd1'],
  ] as const)('rejects removed database layout %j rather than allocating a binding', (config, key) => {
    expect(() => resolveLocalDevBindings(config)).toThrow(`config.${key} has been removed`);
  });
});
