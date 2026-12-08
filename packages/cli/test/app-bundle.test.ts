import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { constants as osConstants, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncAppBundle, syncAppBundleFunctions } from '../src/lib/app-bundle.js';
import { resolveTsxCommand } from '../src/lib/node-tools.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testRequire = createRequire(import.meta.url);
const tsxCommand = resolveTsxCommand();
const tsxExecOptions = /\.cmd$/i.test(tsxCommand.command) ? { shell: true as const } : {};
const tempDirs: string[] = [];
const CLEANUP_RETRY_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 20,
  retryDelay: 250,
} as const;

interface BufferedProcessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runBufferedProcess(
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio = {},
): Promise<BufferedProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: 'pipe',
    });
    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (status, signal) => {
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function createTempProject(name: string): string {
  const dir = join(tmpdir(), `flarebase-app-bundle-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function cleanupTemporaryDirectory(dir: string): void {
  rmSync(dir, CLEANUP_RETRY_OPTIONS);
}

async function inspectBundledModules(configPath: string, functionPath: string): Promise<{
  metaTag?: string;
  hasGet: boolean;
  responseText?: string;
}> {
  // Vite's SSR loader only resolves modules inside its configured filesystem
  // roots. App-bundle fixtures intentionally live in the OS temp directory,
  // so probe their generated ESM in a plain Node child process.
  const result = await runBufferedProcess(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      [
        'const [configUrl, functionUrl] = process.argv.slice(1);',
        'const configModule = await import(configUrl);',
        'const functionModule = await import(functionUrl);',
        'const config = configModule.default ?? configModule;',
        'const response = typeof functionModule.GET === "function" ? await functionModule.GET() : null;',
        'console.log(JSON.stringify({',
        '  metaTag: config.metaTag,',
        '  hasGet: typeof functionModule.GET === "function",',
        '  responseText: response ? await response.text() : undefined,',
        '}));',
      ].join('\n'),
      pathToFileURL(configPath).href,
      pathToFileURL(functionPath).href,
    ],
    {},
  );
  if (result.status !== 0) {
    throw new Error(`Native app-bundle probe failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout) as {
    metaTag?: string;
    hasGet: boolean;
    responseText?: string;
  };
}

function readBundledPackageVersion(runtimeNodeModulesDir: string, packageName: string): string | null {
  try {
    return JSON.parse(
      readFileSync(join(runtimeNodeModulesDir, ...packageName.split('/'), 'package.json'), 'utf-8'),
    ).version as string;
  } catch {
    return null;
  }
}

function resolveInstalledPackageVersion(packageName: string): string {
  let current = dirname(testRequire.resolve(packageName, { paths: [packageDir] }));

  while (true) {
    const manifestPath = join(current, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { name?: string; version?: string };
      if (manifest.name === packageName && typeof manifest.version === 'string') {
        return manifest.version;
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`Could not resolve installed package version for ${packageName}.`);
    }
    current = parent;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    cleanupTemporaryDirectory(dir);
  }
}, 120_000);

beforeEach(async () => {
  // Vitest starts an asynchronous task-status RPC immediately before each test.
  // Yield once so a sequence of expensive synchronous bundle copies cannot starve it.
  await new Promise<void>((resolve) => setImmediate(resolve));
});

describe('Worker bundle', () => {
  it('rejects a plugin function that shares a file function name before publishing a bundle', () => {
    const projectDir = createTempProject('plugin-function-conflict');
    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    writeFileSync(join(projectDir, 'flarebase.config.ts'), `
      export default { plugins: [{
        name: 'audit-plugin', pluginApiVersion: 1, config: {},
        functions: { report: { trigger: { type: 'http', method: 'POST' }, handler: async () => null } },
      }] };
    `);
    writeFileSync(join(projectDir, 'functions', 'report.ts'), 'export const GET = async () => "app";');
    expect(() => syncAppBundle(projectDir, 'bundle'))
      .toThrow(/Duplicate function name 'report'.*audit-plugin.*application function/);
    expect(existsSync(join(projectDir, 'bundle'))).toBe(false);
  });

  it('bundles a business Worker and keeps its generated FlareBase runtime import local', () => {
    const projectDir = createTempProject('business-worker');
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    writeFileSync(join(projectDir, 'flarebase.config.ts'), 'export default {};\n');
    writeFileSync(join(projectDir, 'wrangler.toml'), [
      'name = "business-worker"',
      `"main" = 'src/worker.ts'`,
      '[durable_objects]',
      'bindings = [{ name = "ROOM", class_name = "GameSession" }]',
      '',
    ].join('\n'));
    writeFileSync(join(projectDir, 'src', 'worker.ts'), [
      'import flarebase from "../.flarebase/runtime/server/src/index.js";',
      'export * from "../.flarebase/runtime/server/src/index.js";',
      'export { GameSession } from "./session.js";',
      'export default flarebase;',
    ].join('\n'));
    writeFileSync(join(projectDir, 'src', 'session.ts'), [
      'import { DurableObject } from "cloudflare:workers";',
      'export class GameSession extends DurableObject {}',
    ].join('\n'));

    const result = syncAppBundle(projectDir, 'app');
    const serverEntry = '.flarebase/runtime/server/bundle/worker/index.js';
    expect(serverEntry).toBe('.flarebase/runtime/server/bundle/worker/index.js');
    expect(readFileSync(join(result.outputDir, 'wrangler.toml'), 'utf-8')).toContain(
      `main = "${serverEntry}"\n[durable_objects]\nbindings = [{ name = "ROOM", class_name = "GameSession" }]`,
    );
    const worker = readFileSync(join(result.outputDir, serverEntry), 'utf-8');
    expect(worker).toContain('from "../../src/index.js"');
    expect(worker).toContain('from "cloudflare:workers"');
    expect(worker).toContain('GameSession');
    const runtimePath = resolve(dirname(join(result.outputDir, serverEntry)), '../../src/index.ts');
    expect(existsSync(runtimePath)).toBe(true);
  });

  it('rejects protected compile selectors while copying the source Wrangler config', () => {
    const projectDir = createTempProject('protected-wrangler-selector');
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `export default { release: true, database: { tables: {} } };\n`,
    );
    writeFileSync(
      join(projectDir, 'wrangler.toml'),
      'name = "unsafe-worker"\nenv = { production = { define = { "FLAREBASE_LOCAL_DEV_BUILD" = "true" } } }\n',
    );

    expect(() => syncAppBundle(projectDir, 'unsafe-selector-bundle')).toThrow(/FLAREBASE_LOCAL_DEV_BUILD/i);
  });

  it('refuses to emit a release bundle containing an inline CAPTCHA secret', () => {
    const projectDir = createTempProject('captcha-secret');
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `export default {
  release: true,
  baseUrl: 'https://api.example.test',
  captcha: {
    siteKey: 'synthetic-site-key',
    secretKey: 'must-not-enter-artifact',
    hostnames: ['api.example.test'],
  },
};\n`,
    );

    expect(() => syncAppBundle(projectDir, 'unsafe-bundle')).toThrow(/cannot bundle captcha\.secretKey/i);
  });

  it('emits one deterministic managed schedule inventory for filesystem, plugin, extra, and system sources', () => {
    const projectDir = createTempProject('managed-schedules');
    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `import { defineConfig, defineFunction } from '@flarebase/shared';

export default defineConfig({
  database: { tables: {} },
  plugins: [{
    name: 'synthetic-plugin',
    pluginApiVersion: 1,
    config: {},
    functions: {
      cleanup: defineFunction({
        trigger: { type: 'schedule', cron: '0 2 * * *' },
        handler: async () => undefined,
      }),
    },
  }],
  cloudflare: { extraCrons: ['15 * * * *', ' 15  * * * * '] },
});
`,
    );
    writeFileSync(
      join(projectDir, 'functions', 'nightly.ts'),
      `import { defineFunction } from '@flarebase/shared';
export default defineFunction({
  trigger: { type: 'schedule', cron: '0 2 * * *' },
  handler: async () => undefined,
});
export const quarterHour = defineFunction({
  trigger: { type: 'schedule', cron: '15 * * * *' },
  handler: async () => undefined,
});
`,
    );

    const first = syncAppBundle(projectDir, 'first');
    const second = syncAppBundle(projectDir, 'second');
    expect(first.schedules.schemaVersion).toBe(1);
    expect(existsSync(join(first.outputDir, '.flarebase', 'self-host'))).toBe(false);
    expect(second.schedules.digest).toBe(first.schedules.digest);
    expect(first.schedules.entries.map((entry) => entry.id)).toEqual([
      'app-function:nightly#default',
      'app-function:nightly#quarterHour',
      'extra-cron:15 * * * *',
      'plugin-function:synthetic-plugin/cleanup',
      'system:maintenance',
    ]);
    expect(first.schedules.crons).toEqual(['0 2 * * *', '0 3 * * *', '15 * * * *']);

    writeFileSync(
      join(projectDir, 'functions', 'future.ts'),
      `import { defineFunction } from '@flarebase/shared';
export default defineFunction({
  trigger: { type: 'schedule', cron: '5 6 * * *' },
  handler: async () => undefined,
});
`,
    );
    const refreshed = syncAppBundle(projectDir, first.outputDir);
    expect(existsSync(join(first.outputDir, 'flarebase-app.json'))).toBe(false);
    expect(refreshed.schedules.entries.map((entry) => entry.id))
      .toContain('app-function:future#default');
    expect(refreshed.schedules.digest).not.toBe(first.schedules.digest);
  });

  it.each(['after-runtime-scaffold', 'after-previous-rename', 'after-generation-rename'] as const)(
    'keeps a coherent generation after a %s publication fault',
    (faultPoint) => {
      const projectDir = createTempProject(`atomic-${faultPoint}`);
      writeFileSync(
        join(projectDir, 'flarebase.config.ts'),
        "export default { database: { tables: {} } };\n",
      );
      const initial = syncAppBundle(projectDir, 'live');
      if (faultPoint === 'after-previous-rename') {
        const currentGeneration = realpathSync(initial.outputDir);
        rmSync(initial.outputDir, { force: true });
        renameSync(currentGeneration, initial.outputDir);
        expect(lstatSync(initial.outputDir).isDirectory()).toBe(true);
      }
      const configModule = join(initial.outputDir, '.flarebase/runtime/server/bundle/config/flarebase.config.bundle.js');
      const adminIndex = join(initial.outputDir, '.flarebase/runtime/server/app-assets/admin/index.html');
      const configBefore = readFileSync(configModule, 'utf-8');
      const assetsBefore = readFileSync(adminIndex);
      writeFileSync(
        join(projectDir, 'flarebase.config.ts'),
        "export default { database: { tables: {} }, cloudflare: { extraCrons: [\"5 6 * * *\"] } };\n",
      );

      expect(() => syncAppBundle(projectDir, initial.outputDir, {
        publicationFaultInjector(point) {
          if (point === faultPoint) throw new Error(`synthetic ${faultPoint}`);
        },
      })).toThrow(`synthetic ${faultPoint}`);

      const configAfter = readFileSync(configModule, 'utf-8');
      if (faultPoint === 'after-generation-rename') {
        expect(configAfter).not.toEqual(configBefore);
        expect(configAfter).toContain('5 6 * * *');
      } else {
        expect(configAfter).toEqual(configBefore);
      }
      expect(readFileSync(adminIndex)).toEqual(assetsBefore);
      expect(readdirSync(projectDir).filter((name) => (
        name.startsWith('.live.sync-') || name.startsWith('.live.previous-')
      ))).toEqual([]);
    },
  );

  it.each([
    'after-bundle-build',
    'after-generation-fsync',
    'before-current-pointer-rename',
    'after-generation-rename',
  ] as const)(
    'keeps a complete current generation after a real SIGKILL at %s',
    { timeout: 180_000 },
    async (faultPoint) => {
      if (process.platform === 'win32') return;
      const projectDir = createTempProject(`hard-crash-${faultPoint}`);
      writeFileSync(
        join(projectDir, 'flarebase.config.ts'),
        "export default { database: { tables: {} } };\n",
      );
      const initial = syncAppBundle(projectDir, 'live');
      expect(lstatSync(initial.outputDir).isSymbolicLink()).toBe(true);
      const initialGeneration = realpathSync(initial.outputDir);
      writeFileSync(
        join(projectDir, 'flarebase.config.ts'),
        "export default { database: { tables: {} }, cloudflare: { extraCrons: [\"5 6 * * *\"] } };\n",
      );
      const crashScript = join(projectDir, 'crash-publication.mts');
      const appBundleModule = pathToFileURL(
        resolve(packageDir, 'src', 'lib', 'app-bundle.ts'),
      ).href;
      writeFileSync(crashScript, [
        `import { syncAppBundle } from ${JSON.stringify(appBundleModule)};`,
        'const [projectDir, outputDir, faultPoint] = process.argv.slice(2);',
        'syncAppBundle(projectDir, outputDir, {',
        '  publicationFaultInjector(point) {',
        "    if (point === faultPoint) process.kill(process.pid, 'SIGKILL');",
        '  },',
        '});',
      ].join('\n'));

      const crashed = await runBufferedProcess(
        tsxCommand.command,
        [
          ...tsxCommand.argsPrefix,
          crashScript,
          projectDir,
          initial.outputDir,
          faultPoint,
        ],
        { ...tsxExecOptions },
      );
      const killedBySigkill = (
        (crashed.status === null && crashed.signal === 'SIGKILL')
        || (
          crashed.signal === null
          && crashed.status === 128 + osConstants.signals.SIGKILL
        )
      );
      expect(
        killedBySigkill,
        `hard-crash child status=${String(crashed.status)} signal=${String(crashed.signal)}; `
          + `stderr (first 2048 characters): ${crashed.stderr.slice(0, 2_048)}`,
      ).toBe(true);
      expect(existsSync(initial.outputDir)).toBe(true);
      expect(lstatSync(initial.outputDir).isSymbolicLink()).toBe(true);
      const configModule = join(initial.outputDir, '.flarebase/runtime/server/bundle/config/flarebase.config.bundle.js');
      const config = readFileSync(configModule, 'utf-8');
      const generation = realpathSync(initial.outputDir);
      if (faultPoint === 'after-generation-rename') {
        expect(config).toContain('5 6 * * *');
        expect(generation).not.toBe(initialGeneration);
      } else {
        expect(config).not.toContain('5 6 * * *');
        expect(generation).toBe(initialGeneration);
      }
      expect(existsSync(join(initial.outputDir, 'wrangler.toml'))).toBe(true);
      expect(existsSync(join(initial.outputDir, '.flarebase/runtime/server/src/index.ts'))).toBe(true);
      expect(existsSync(join(initial.outputDir, '.flarebase/runtime/server/app-assets/admin/index.html'))).toBe(true);
      const recovered = syncAppBundle(projectDir, initial.outputDir);
      expect(recovered.schedules.crons).toContain('5 6 * * *');
      expect(
        readdirSync(projectDir).filter((name) => (
          name.startsWith('.live.sync-') || name.startsWith('.live.current-')
        )),
      ).toEqual([]);
      expect(
        readdirSync(join(projectDir, '.live.generations'), { withFileTypes: true })
          .filter((entry) => entry.isDirectory()),
      ).toHaveLength(2);
    },
  );

  it('builds a self-contained app bundle that does not rely on project config or function source files', async () => {
    const projectDir = createTempProject('self-contained');
    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    mkdirSync(join(projectDir, 'config'), { recursive: true });
    mkdirSync(join(projectDir, 'lib'), { recursive: true });

    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `import { defineConfig } from '@flarebase/shared';
import { META_TAG } from './config/meta';

export default defineConfig({
  database: { tables: {} },
  metaTag: META_TAG,
});
`,
    );
    writeFileSync(
      join(projectDir, 'flarebase.test.config.ts'),
      `export default {
  metaTag: 'bundle-test',
};
`,
    );
    writeFileSync(
      join(projectDir, 'wrangler.toml'),
      [
        'name = "bundle-worker"',
        'account_id = "acct-123"',
        '',
        '[assets]',
        'directory = ".flarebase/runtime/server/admin-build"',
        'binding = "ASSETS"',
      ].join('\n'),
    );
    writeFileSync(join(projectDir, 'config', 'meta.ts'), `export const META_TAG = 'bundle-ok';\n`);
    writeFileSync(join(projectDir, 'lib', 'message.ts'), `export const MESSAGE = 'hello bundle';\n`);
    writeFileSync(
      join(projectDir, 'functions', 'health.ts'),
      `import { MESSAGE } from '../lib/message';

export async function GET() {
  return new Response(MESSAGE);
}
`,
    );

    const { outputDir, functions } = syncAppBundle(projectDir, 'app-bundle');
    expect(functions).toHaveLength(1);
    const generatedConfigShim = readFileSync(
      join(outputDir, '.flarebase', 'runtime', 'server', 'src', 'generated-config.ts'),
      'utf-8',
    );
    const runtimeTestShim = readFileSync(
      join(outputDir, '.flarebase', 'runtime', 'server', 'flarebase.test.config.ts'),
      'utf-8',
    );
    const registry = readFileSync(
      join(outputDir, '.flarebase', 'runtime', 'server', 'src', '_functions-registry.ts'),
      'utf-8',
    );

    expect(generatedConfigShim).toContain("import config from '../bundle/config/flarebase.config.bundle.js'");
    expect(runtimeTestShim).toContain("import config from './bundle/config/flarebase.test.config.bundle.js'");
    expect(registry).toContain("../bundle/functions/health.js");

    rmSync(join(projectDir, 'flarebase.config.ts'), { force: true });
    rmSync(join(projectDir, 'flarebase.test.config.ts'), { force: true });
    rmSync(join(projectDir, 'functions'), { recursive: true, force: true });
    rmSync(join(projectDir, 'config'), { recursive: true, force: true });
    rmSync(join(projectDir, 'lib'), { recursive: true, force: true });

    const bundledConfigPath = join(
      outputDir,
      '.flarebase',
      'runtime',
      'server',
      'bundle',
      'config',
      'flarebase.config.bundle.js',
    );
    const bundledFunctionPath = join(
      outputDir,
      '.flarebase',
      'runtime',
      'server',
      'bundle',
      'functions',
      'health.js',
    );
    expect(existsSync(bundledConfigPath)).toBe(true);
    expect(existsSync(bundledFunctionPath)).toBe(true);

    const moduleProbe = await inspectBundledModules(bundledConfigPath, bundledFunctionPath);
    expect(moduleProbe.metaTag).toBe('bundle-ok');
    expect(moduleProbe.hasGet).toBe(true);
    expect(moduleProbe.responseText).toBe('hello bundle');
    expect(existsSync(join(outputDir, 'wrangler.toml'))).toBe(true);
    expect(readFileSync(join(outputDir, 'wrangler.toml'), 'utf-8')).toContain('name = "bundle-worker"');
    expect(readFileSync(join(outputDir, 'wrangler.toml'), 'utf-8')).toContain('directory = ".flarebase/runtime/server/app-assets"');
    expect(readFileSync(join(outputDir, 'wrangler.toml'), 'utf-8')).not.toContain('directory = ".flarebase/runtime/server/admin-build"');
  });

  it('syncs an existing app bundle in place and removes stale bundled modules', () => {
    const projectDir = createTempProject('sync');
    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    mkdirSync(join(projectDir, 'web', 'dist'), { recursive: true });

    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  database: { tables: {} },
  frontend: {
    directory: './web/dist',
  },
});
`,
    );
    writeFileSync(
      join(projectDir, 'flarebase.test.config.ts'),
      `export default {
  env: 'initial-test',
};
`,
    );
    writeFileSync(
      join(projectDir, 'functions', 'one.ts'),
      `export async function GET() {
  return new Response('one');
}
`,
    );
    writeFileSync(join(projectDir, 'web', 'dist', 'index.html'), '<!doctype html><title>v1</title>');

    const bundle = syncAppBundle(projectDir, 'refreshable-bundle', {
      injectedEnv: {
        FEATURE_FLAG: 'one',
      },
    });

    expect(existsSync(join(bundle.outputDir, '.dev.vars'))).toBe(false);
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'functions', 'one.js'))).toBe(true);
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'config', 'flarebase.test.config.bundle.js'))).toBe(true);
    expect(readFileSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'app-assets', 'index.html'), 'utf-8')).toContain('v1');
    expect(readFileSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'src', 'generated-config.ts'), 'utf-8')).toContain('"FEATURE_FLAG": "one"');

    rmSync(join(projectDir, 'functions', 'one.ts'), { force: true });
    rmSync(join(projectDir, 'flarebase.test.config.ts'), { force: true });
    writeFileSync(
      join(projectDir, 'functions', 'two.ts'),
      `export async function GET() {
  return new Response('two');
}
`,
    );
    writeFileSync(join(projectDir, 'web', 'dist', 'index.html'), '<!doctype html><title>v2</title>');

    const refreshed = syncAppBundle(projectDir, bundle.outputDir, {
      injectedEnv: {
        FEATURE_FLAG: 'two',
      },
    });

    expect(refreshed.functions.length).toBe(1);
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'functions', 'one.js'))).toBe(false);
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'functions', 'two.js'))).toBe(true);
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'config', 'flarebase.test.config.bundle.js'))).toBe(false);
    expect(readFileSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'app-assets', 'index.html'), 'utf-8')).toContain('v2');
    expect(readFileSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'src', 'generated-config.ts'), 'utf-8')).toContain('"FEATURE_FLAG": "two"');
    expect(
      readFileSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'flarebase.test.config.ts'), 'utf-8'),
    ).toContain("import config from './src/generated-config.ts'");
  });

  it('keeps the live function bundle and registry intact when a refresh compile fails', () => {
    const projectDir = createTempProject('sync-failure');
    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `export default {
  database: { tables: {} },
};
`,
    );
    writeFileSync(
      join(projectDir, 'functions', 'health.ts'),
      `export async function GET() {
  return new Response('healthy');
}
`,
    );

    const bundle = syncAppBundle(projectDir, 'refreshable-bundle');
    const functionPath = join(
      bundle.outputDir,
      '.flarebase',
      'runtime',
      'server',
      'bundle',
      'functions',
      'health.js',
    );
    const registryPath = join(
      bundle.outputDir,
      '.flarebase',
      'runtime',
      'server',
      'src',
      '_functions-registry.ts',
    );
    const previousFunction = readFileSync(functionPath, 'utf-8');
    const previousRegistry = readFileSync(registryPath, 'utf-8');

    writeFileSync(join(projectDir, 'functions', 'health.ts'), 'export async function GET( {');

    expect(() => syncAppBundle(projectDir, bundle.outputDir)).toThrow();
    expect(readFileSync(functionPath, 'utf-8')).toBe(previousFunction);
    expect(readFileSync(registryPath, 'utf-8')).toBe(previousRegistry);
  });

  it('refreshes dev functions without replacing the served frontend assets', () => {
    const projectDir = createTempProject('function-only-sync');
    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    mkdirSync(join(projectDir, 'web', 'dist'), { recursive: true });
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      `export default {
  database: { tables: {} },
  frontend: { directory: './web/dist' },
};
`,
    );
    writeFileSync(join(projectDir, 'functions', 'one.ts'), 'export const GET = () => new Response("one");');
    writeFileSync(join(projectDir, 'web', 'dist', 'index.html'), '<title>served-v1</title>');

    const bundle = syncAppBundle(projectDir, 'refreshable-bundle');
    const servedIndexPath = join(
      bundle.outputDir,
      '.flarebase',
      'runtime',
      'server',
      'app-assets',
      'index.html',
    );

    rmSync(join(projectDir, 'functions', 'one.ts'), { force: true });
    writeFileSync(join(projectDir, 'functions', 'two.ts'), 'export const GET = () => new Response("two");');
    writeFileSync(join(projectDir, 'web', 'dist', 'index.html'), '<title>unserved-v2</title>');

    const functions = syncAppBundleFunctions(projectDir, bundle.outputDir);

    expect(functions.map((fn) => fn.name)).toEqual(['two']);
    expect(readFileSync(servedIndexPath, 'utf-8')).toContain('served-v1');
    expect(readFileSync(servedIndexPath, 'utf-8')).not.toContain('unserved-v2');
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'functions', 'one.js'))).toBe(false);
    expect(existsSync(join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'functions', 'two.js'))).toBe(true);
  });


  it('keeps runtime source and dependencies aligned with the CLI server graph', () => {
    const projectDir = createTempProject('conflicting-consumer-server');
    const serverDir = join(projectDir, 'node_modules', '@flarebase', 'server');
    const fixtureDependencyDir = join(projectDir, 'node_modules', 'fixture-runtime-dependency');

    mkdirSync(join(projectDir, 'functions'), { recursive: true });
    mkdirSync(join(serverDir, 'src'), { recursive: true });
    mkdirSync(join(serverDir, 'admin-build'), { recursive: true });
    mkdirSync(fixtureDependencyDir, { recursive: true });

    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      "export default { database: { tables: {} } };\n",
    );
    writeFileSync(
      join(projectDir, 'functions', 'health.ts'),
      "export async function GET() { return new Response('ok'); }\n",
    );
    writeFileSync(join(serverDir, 'src', 'index.ts'), 'export const consumerRuntime = true;\n');
    writeFileSync(
      join(serverDir, 'admin-build', 'index.html'),
      '<!doctype html><title>consumer admin</title>\n',
    );
    writeFileSync(
      join(serverDir, 'package.json'),
      JSON.stringify({
        name: '@flarebase/server',
        version: '9.9.9-consumer-fixture',
        dependencies: { 'fixture-runtime-dependency': '1.2.3' },
      }),
    );
    writeFileSync(
      join(fixtureDependencyDir, 'package.json'),
      JSON.stringify({ name: 'fixture-runtime-dependency', version: '1.2.3' }),
    );
    writeFileSync(join(fixtureDependencyDir, 'index.js'), 'export const fixture = true;\n');

    const bundle = syncAppBundle(projectDir, 'worker-bundle');
    const runtimeRoot = join(bundle.outputDir, '.flarebase', 'runtime', 'server');

    expect(
      readBundledPackageVersion(join(runtimeRoot, 'node_modules'), 'fixture-runtime-dependency'),
    ).toBeNull();
    expect(readFileSync(join(runtimeRoot, 'src', 'index.ts'), 'utf-8')).not.toContain('consumerRuntime');
    expect(readFileSync(join(runtimeRoot, 'admin-build', 'index.html'), 'utf-8')).not.toContain('consumer admin');
    expect(readBundledPackageVersion(join(runtimeRoot, 'node_modules'), 'hono')).toBe(
      resolveInstalledPackageVersion('hono'),
    );
  });

  it('bundles inline config.actors importing cloudflare:sockets and injects ACTORS DO migration', () => {
    const projectDir = createTempProject('actors-cloudflare-sockets');
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      [
        "import { connect } from 'cloudflare:sockets';",
        "import { defineActor, defineConfig } from '@flarebase/shared';",
        '',
        'export default defineConfig({',
        '  actors: {',
        "    'socket-proxy': defineActor<{ connected?: boolean }>({",
        '      async onCall(ctx, method) {',
        "        if (method === 'connect') return connect({ hostname: 'example.com', port: 443 });",
        '        return { name: ctx.name, key: ctx.key };',
        '      },',
        '    }),',
        '  },',
        '});',
        '',
      ].join('\n'),
    );

    const bundle = syncAppBundle(projectDir, 'worker-bundle');
    const bundledConfig = readFileSync(
      join(bundle.outputDir, '.flarebase', 'runtime', 'server', 'bundle', 'config', 'flarebase.config.bundle.js'),
      'utf-8',
    );
    const stagedWrangler = readFileSync(join(bundle.outputDir, 'wrangler.toml'), 'utf-8');

    expect(bundledConfig).toContain('cloudflare:sockets');
    expect(stagedWrangler).toContain('{ name = "ACTORS", class_name = "ActorDO" }');
    expect(stagedWrangler).toContain('tag = "flarebase-actors-v1"');
    expect(stagedWrangler).toContain('new_sqlite_classes = ["ActorDO"]');
    expect(stagedWrangler).not.toContain('AuthDO');
    expect(stagedWrangler).not.toContain('DatabaseLiveDO');
    expect(stagedWrangler).not.toContain('RoomsDO');
    expect(stagedWrangler).not.toContain('LogsDO');
  });

  it('omits all Durable Object bindings and migrations for configs that do not enable DO features', () => {
    const projectDir = createTempProject('minimal-no-do');
    writeFileSync(
      join(projectDir, 'flarebase.config.ts'),
      [
        "import { defineConfig } from '@flarebase/shared';",
        'export default defineConfig({',
        '  auth: { emailAuth: true },',
        '  database: { tables: { notes: { schema: { title: { type: "string" } } } } },',
        '});',
        '',
      ].join('\n'),
    );

    const bundle = syncAppBundle(projectDir, 'worker-bundle');
    const stagedWrangler = readFileSync(join(bundle.outputDir, 'wrangler.toml'), 'utf-8');

    expect(stagedWrangler).not.toContain('[durable_objects]');
    expect(stagedWrangler).not.toContain('[[migrations]]');
    expect(stagedWrangler).not.toContain('AuthDO');
    expect(stagedWrangler).not.toContain('RoomsDO');
  });
});
