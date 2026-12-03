import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setContext } from '../src/lib/cli-context.js';

const ensureCloudflareAuth = vi.fn();
const ensureWranglerToml = vi.fn();
const ensureRuntimeScaffold = vi.fn();
const loadConfigSafe = vi.fn(() => ({
  release: true,
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string' },
        },
      },
    },
  },
}));
const buildSnapshot = vi.fn(() => ({ version: 'test-snapshot' }));
const saveSnapshot = vi.fn();
const loadSnapshot = vi.fn(() => ({ version: 'saved-snapshot' }));
const detectDestructiveChanges = vi.fn(() => [{
  table: 'posts',
  type: 'table_deleted',
  detail: 'posts was deleted',
}]);
const filterAutoPassChanges = vi.fn((changes) => changes);

vi.mock('../src/lib/cf-auth.js', () => ({
  ensureCloudflareAuth,
  ensureWranglerToml,
}));

vi.mock('../src/lib/runtime-scaffold.js', () => ({
  ensureRuntimeScaffold,
  getRuntimeServerSrcDir: vi.fn(() => '/tmp/runtime'),
  INTERNAL_D1_BINDINGS: [],
  writeRuntimeConfigShim: vi.fn(),
}));

vi.mock('../src/lib/load-config.js', () => ({
  loadConfigSafe,
}));

vi.mock('../src/lib/schema-check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/schema-check.js')>();
  return {
    ...actual,
    buildSnapshot,
    saveSnapshot,
    loadSnapshot,
    detectDestructiveChanges,
    filterAutoPassChanges,
  };
});

describe('deploy command agent mode', () => {
  let testDir: string;
  let originalCwd: string;
  let originalAmbient: Record<string, string | undefined>;
  const ambientNames = [
    'FLAREBASE_CONFIG', 'FLAREBASE_TEST', 'FLAREBASE_USE_TEST_CONFIG', 'VITEST',
    'VITEST_WORKER_ID', 'VITEST_POOL_ID', 'NODE_ENV', 'FLAREBASE_RUNTIME_MODE',
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    setContext({ json: false, quiet: false, verbose: false, nonInteractive: true });
    testDir = join(tmpdir(), `eb-deploy-agent-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
    writeFileSync(join(testDir, 'flarebase.config.ts'), 'export default {};');
    originalCwd = process.cwd();
    process.chdir(testDir);
    originalAmbient = Object.fromEntries(ambientNames.map((name) => [name, process.env[name]]));
    for (const name of ambientNames) delete process.env[name];
    process.env.NODE_ENV = 'production';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const name of ambientNames) {
      const value = originalAmbient[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    setContext({ json: false, quiet: false, verbose: false, nonInteractive: false });
    vi.restoreAllMocks();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('rejects a destructive change before asking for a release admin email', async () => {
    const { deployCommand } = await import('../src/commands/deploy.js');

    await expect(deployCommand.parseAsync([], { from: 'user' })).rejects.toMatchObject({
      payload: expect.objectContaining({
        status: 'error',
        code: 'destructive_schema_migration_required',
        field: 'ifDestructive',
      }),
    });

    expect(saveSnapshot).not.toHaveBeenCalled();
    expect(ensureCloudflareAuth).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
