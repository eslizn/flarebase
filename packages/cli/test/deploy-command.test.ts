import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setContext } from '../src/lib/cli-context.js';

const ensureCloudflareAuth = vi.fn();
const ensureWranglerToml = vi.fn();
const ensureRuntimeScaffold = vi.fn();
const syncAppBundle = vi.fn((projectDir: string, outputDir: string, _options?: Record<string, unknown>) => ({
  outputDir: join(projectDir, outputDir),
  frontend: {
    enabled: true,
    mountPath: '/',
    spaFallback: true,
  },
  functions: [{ name: 'health' }],
}));
const loadConfigSafe = vi.fn((): Record<string, unknown> => ({
  release: true,
  database: {
    tables: {
      posts: { schema: { title: { type: 'string' } } },
    },
  },
}));
const saveSnapshot = vi.fn();
const loadSnapshot = vi.fn(() => null);

vi.mock('../src/lib/cf-auth.js', () => ({
  ensureCloudflareAuth,
  ensureWranglerToml,
}));

vi.mock('../src/lib/runtime-scaffold.js', () => ({
  ensureRuntimeScaffold,
  getRuntimeServerSrcDir: vi.fn(() => '/tmp/runtime'),
  INTERNAL_D1_BINDINGS: [],
}));

vi.mock('../src/lib/app-bundle.js', () => ({
  syncAppBundle,
}));

vi.mock('../src/lib/load-config.js', () => ({
  loadConfigSafe,
}));

vi.mock('../src/lib/schema-check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/schema-check.js')>();
  return {
    ...actual,
    saveSnapshot,
    loadSnapshot,
  };
});

describe('deploy command dry-run', () => {
  let testDir: string;
  let originalCwd: string;
  let originalAmbient: Record<string, string | undefined>;
  const ambientNames = [
    'FLAREBASE_CONFIG', 'FLAREBASE_TEST', 'FLAREBASE_USE_TEST_CONFIG', 'VITEST',
    'VITEST_WORKER_ID', 'VITEST_POOL_ID', 'NODE_ENV', 'FLAREBASE_RUNTIME_MODE',
  ];

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    testDir = join(tmpdir(), `eb-deploy-command-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
    writeFileSync(join(testDir, 'flarebase.config.ts'), 'export default {};');
    originalCwd = process.cwd();
    process.chdir(testDir);
    originalAmbient = Object.fromEntries(ambientNames.map((name) => [name, process.env[name]]));
    for (const name of ambientNames) delete process.env[name];
    process.env.NODE_ENV = 'production';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    setContext({ json: false });
    process.chdir(originalCwd);
    for (const name of ambientNames) {
      const value = originalAmbient[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.restoreAllMocks();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('builds a deploy dry-run bundle while skipping remote auth and snapshot writes', async () => {
    const { deployCommand } = await import('../src/commands/deploy.js');

    await deployCommand.parseAsync(['--dry-run'], { from: 'user' });

    expect(loadConfigSafe).toHaveBeenCalled();
    expect(syncAppBundle).toHaveBeenCalledWith(
      expect.any(String),
      join('.flarebase', 'targets', 'deploy-app-dry-run'),
      expect.any(Object),
    );
    expect(syncAppBundle.mock.calls[0]?.[2]).not.toHaveProperty('injectedEnv');
    expect(ensureCloudflareAuth).not.toHaveBeenCalled();
    expect(ensureWranglerToml).not.toHaveBeenCalled();
    expect(ensureRuntimeScaffold).not.toHaveBeenCalled();
    expect(saveSnapshot).not.toHaveBeenCalled();
  });

  it.each([{}, { release: false }, { release: true }])('preflights without a release-mode warning for %j', async (config) => {
    setContext({ json: true });
    loadConfigSafe.mockReturnValueOnce(config);
    const { deployCommand } = await import('../src/commands/deploy.js');
    await deployCommand.parseAsync(['--dry-run'], { from: 'user' });
    const output = vi.mocked(console.log).mock.calls[0]![0];
    expect(JSON.parse(output)).toMatchObject({ status: 'dry-run', warnings: 0, errors: 0 });
    expect(console.error).not.toHaveBeenCalled();
    expect(ensureCloudflareAuth).not.toHaveBeenCalled();
  });

  it('emits one JSON result while sending configuration warnings to stderr', async () => {
    setContext({ json: true });
    loadConfigSafe.mockReturnValueOnce({ release: true, cors: { origin: '*' } });
    const { deployCommand } = await import('../src/commands/deploy.js');
    await deployCommand.parseAsync(['--dry-run'], { from: 'user' });

    expect(console.log).toHaveBeenCalledTimes(1);
    const output = vi.mocked(console.log).mock.calls[0]![0];
    expect(JSON.parse(output)).toMatchObject({ status: 'dry-run', warnings: 1, errors: 0 });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('⚠'), expect.stringContaining('cors.origin'));
    expect(ensureCloudflareAuth).not.toHaveBeenCalled();
  });
});
