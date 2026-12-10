import { Command } from 'commander';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { findAppProjectRoot } from '../lib/app-bundle.js';
import { MIN_NODE_VERSION } from '../lib/node-version.js';
import { readFrameworkPackage, type FrameworkPackageSpec } from '../lib/project-runtime.js';
import { deriveProjectSlug, ensureLocalWranglerToml, ensureRuntimeScaffold } from '../lib/runtime-scaffold.js';

/**
 * `flarebase init [dir]` — Project scaffolding.
 * Creates flarebase.config.ts, functions/, .env.example, and .gitignore.
 */
export const initCommand = new Command('init')
  .description('Initialize a new FlareBase project')
  .argument('[dir]', 'Project directory', '.')
  .option('--no-dev', 'Skip automatically starting the dev server after scaffolding')
  .option('--no-storage', 'Skip generating the default R2 STORAGE binding in wrangler.toml')
  .option('--env-file <path>', 'Explicit runtime variables file for auto-starting dev')
  .option('--open', 'Open the Admin Dashboard when auto-starting the dev server')
  .action(async (dir: string, options: { dev: boolean; open: boolean; storage: boolean; envFile?: string }) => {
    const projectDir = resolve(dir);
    const frameworkPkg = readFrameworkPackage(projectDir)
      ?? readFrameworkPackage(findAppProjectRoot());
    const localEntry = frameworkPkg ? undefined : relative(
      projectDir,
      fileURLToPath(new URL('../../dist/index.js', import.meta.url)),
    ).replace(/\\/g, '/');
    const packageName = frameworkPkg?.name ?? '@eslizn/flarebase';
    const installed = !frameworkPkg || hasInstalledFramework(projectDir, packageName);
    const configImport = frameworkPkg ? packageName : '@flarebase/shared';

    console.log(chalk.blue('⚡ Initializing FlareBase project...'));
    console.log();

    // Create project directory if needed
    if (!existsSync(projectDir)) {
      mkdirSync(projectDir, { recursive: true });
    }

    const configPath = join(projectDir, 'flarebase.config.ts');

    // Create flarebase.config.ts template
    if (!existsSync(configPath)) {
      writeFileSync(configPath, CONFIG_TEMPLATE.replace('@flarebase/shared', configImport));
      console.log(chalk.green('  ✓'), 'flarebase.config.ts');
    } else {
      console.log(chalk.yellow('  ⏭'), 'flarebase.config.ts (already exists)');
    }

    const configDir = join(projectDir, 'config');
    const rateLimitsPath = join(configDir, 'rate-limits.ts');
    if (!existsSync(rateLimitsPath)) {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(rateLimitsPath, RATE_LIMITS_TEMPLATE);
      console.log(chalk.green('  ✓'), 'config/rate-limits.ts');
    } else {
      console.log(chalk.yellow('  ⏭'), 'config/rate-limits.ts (already exists)');
    }

    // Create functions/ directory
    const functionsDir = join(projectDir, 'functions');
    if (!existsSync(functionsDir)) {
      mkdirSync(functionsDir, { recursive: true });
      // Create example function
      writeFileSync(
        join(functionsDir, 'health.ts'),
        EXAMPLE_FUNCTION_TEMPLATE.replace('@flarebase/shared', configImport),
      );
      console.log(chalk.green('  ✓'), 'functions/health.ts');
    } else {
      console.log(chalk.yellow('  ⏭'), 'functions/ (already exists)');
    }

    const envTemplatePath = fileURLToPath(new URL('../templates/.env.example', import.meta.url));
    const envTemplate = readFileSync(
      existsSync(envTemplatePath) ? envTemplatePath : new URL('../../../../.env.example', import.meta.url),
      'utf-8',
    );

    const envExamplePath = join(projectDir, '.env.example');
    if (!existsSync(envExamplePath)) {
      writeFileSync(envExamplePath, envTemplate, { encoding: 'utf-8', flag: 'wx' });
      console.log(chalk.green('  ✓'), '.env.example');
    }

    const packageJsonPath = join(projectDir, 'package.json');
    const generated = buildPackageJsonObject(deriveProjectSlug(projectDir), frameworkPkg, localEntry);
    if (!existsSync(packageJsonPath)) {
      writeFileSync(
        packageJsonPath,
        `${JSON.stringify(generated, null, 2)}\n`,
      );
      console.log(chalk.green('  ✓'), 'package.json');
    } else {
      const packageJsonChanged = ensureScaffoldPackageJson(packageJsonPath, generated);
      console.log(
        packageJsonChanged ? chalk.green('  ✓') : chalk.yellow('  ⏭'),
        packageJsonChanged ? 'package.json (updated)' : 'package.json (already exists)',
      );
    }

    if (frameworkPkg) {
      const scriptsDir = join(projectDir, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      const runnerPath = join(scriptsDir, 'flarebase.mjs');
      if (!existsSync(runnerPath)) writeFileSync(runnerPath, buildProjectRunner(packageName));
      const npmrcPath = join(projectDir, '.npmrc');
      if (!existsSync(npmrcPath)) {
        if (frameworkPkg.spec.startsWith('git+') || frameworkPkg.spec.startsWith('github:')) {
          writeFileSync(npmrcPath, 'allow-git=root\n');
        } else if (frameworkPkg.name.startsWith('@eslizn/')) {
          writeFileSync(npmrcPath, '@eslizn:registry=https://npm.pkg.github.com\n');
        }
      }
    }

    const wranglerPath = join(projectDir, 'wrangler.toml');
    if (!existsSync(wranglerPath)) {
      ensureLocalWranglerToml(projectDir, { includeStorage: options.storage });
      console.log(chalk.green('  ✓'), 'wrangler.toml');
    } else {
      console.log(chalk.yellow('  ⏭'), 'wrangler.toml (already exists)');
    }

    const gitignorePath = join(projectDir, '.gitignore');
    const hadGitignore = existsSync(gitignorePath);
    const gitignoreChanged = ensureScaffoldGitignore(gitignorePath);
    console.log(
      gitignoreChanged ? chalk.green('  ✓') : chalk.yellow('  ⏭'),
      !hadGitignore
        ? '.gitignore'
        : gitignoreChanged
          ? '.gitignore (updated)'
          : '.gitignore (already exists)',
    );

    logManagedMarkdownStatus('AGENTS.md', ensureScaffoldManagedMarkdown(
      join(projectDir, 'AGENTS.md'),
      FLAREBASE_AGENTS_GUIDANCE,
    ));
    logManagedMarkdownStatus('.github/copilot-instructions.md', ensureScaffoldManagedMarkdown(
      join(projectDir, '.github', 'copilot-instructions.md'),
      FLAREBASE_COPILOT_GUIDANCE,
    ));

    if (installed) ensureRuntimeScaffold(projectDir);

    console.log(chalk.green('Project initialized.'));
    const hasProcessSecrets = !!process.env.JWT_USER_SECRET?.trim() && !!process.env.JWT_ADMIN_SECRET?.trim();
    if (!options.dev || !installed || (!options.envFile && !hasProcessSecrets)) {
      if (!installed) console.log('Run npm install to install the pinned FlareBase package.');
      console.log('Copy .env.example to a private file (e.g. .env.local), then run npm run dev -- --env-file .env.local.');
      console.log('Use npm run deploy to deploy to Cloudflare.');
      return;
    }

    // Run dev in the project directory (same process, no redundant npx spawn)
    process.chdir(projectDir);
    const { devCommand } = await import('./dev.js');
    const devArgs: string[] = options.open ? ['--open'] : [];
    if (options.envFile) devArgs.push('--env-file', resolve(projectDir, options.envFile));
    await devCommand.parseAsync(devArgs, { from: 'user' });
  });

// ─── Templates ───

const CONFIG_TEMPLATE = `import { defineConfig } from '@flarebase/shared';
import { rateLimiting } from './config/rate-limits';

export default defineConfig({
  // release: false (default) — access policies are bypassed during development.
  // Set release: true before production deployment to enable deny-by-default access.

  database: {
    tables: {
      // posts: {
      //   schema: { title: { type: 'string', required: true } },
      // },
    },
  },

  // One room type shared by all room IDs. Use handlers.lifecycle / handlers.actions / handlers.timers:
  // room: {
  //   maxPlayers: 8,
  //   handlers: {
  //     lifecycle: {
  //       onCreate(room) {
  //         room.setSharedState(() => ({ status: 'waiting' }));
  //       },
  //     },
  //     actions: {
  //       PING: (_payload, room) => {
  //         room.sendMessage('PONG', { at: Date.now() });
  //       },
  //     },
  //   },
  // },

  auth: {
    emailAuth: true,
  },

  // Uncomment to enable R2 file storage (requires R2 enabled in Cloudflare Dashboard):
  // storage: {
  //   buckets: {
  //     uploads: {
  //       access: {
  //         read: () => true,
  //         write: (auth) => auth !== null,
  //         delete: (auth) => auth !== null,
  //       },
  //     },
  //   },
  // },

  serviceKeys: {
    keys: [
      {
        kid: 'root',
        tier: 'root',
        scopes: ['*'],
        secretSource: 'dashboard',
        secretRef: 'SERVICE_KEY',
      },
    ],
  },

  rateLimiting,

  // CORS: replace with your production frontend origin(s) before deploying.
  // '*' allows requests from any origin and is unsafe for authenticated apps
  // in production. Use an array for multiple origins, e.g.
  //   origin: ['https://app.example.com', 'http://localhost:5173']
  cors: {
    origin: 'http://localhost:5173',
  },
});
`;

const RATE_LIMITS_TEMPLATE = `export const rateLimiting = {
  global: {
    requests: 10_000_000,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1001' },
  },
  db: {
    requests: 100,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1002' },
  },
  storage: {
    requests: 50,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1003' },
  },
  functions: {
    requests: 50,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1004' },
  },
  auth: {
    requests: 30,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1005' },
  },
  authSignin: {
    requests: 10,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1006' },
  },
  authSignup: {
    requests: 10,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1007' },
  },
  events: {
    requests: 100,
    window: '60s',
    binding: { limit: 10_000_000, period: 60, namespaceId: '1008' },
  },
} as const;
`;

const EXAMPLE_FUNCTION_TEMPLATE = `import { defineFunction } from '@flarebase/shared';

export const GET = defineFunction(async () => {
  return Response.json({ ok: true });
});
`;

const GITIGNORE_RULES = [
  'node_modules/',
  'dist/',
  '.wrangler/',
  '.wrangler.generated.*',
  '.dev.vars',
  '.env',
  '.env.*',
  '!.env.example',
  '.flarebase/',
  'flarebase.d.ts',
  '*.local',
] as const;

const GITIGNORE_TEMPLATE = `${GITIGNORE_RULES.join('\n')}\n`;

const FLAREBASE_GUIDANCE_START = '<!-- flarebase:ai-hints:start -->';
const FLAREBASE_GUIDANCE_END = '<!-- flarebase:ai-hints:end -->';

const FLAREBASE_AGENTS_GUIDANCE = `${FLAREBASE_GUIDANCE_START}
# FlareBase AI Instructions

This repository uses FlareBase.

- Check \`flarebase.config.ts\`, \`functions/\`, and the project scripts before changing runtime behavior.
- Choose the SDK by runtime and trust boundary before writing code:
  - browser or other untrusted JS/TS client -> client/web SDK
  - trusted backend using Service Keys -> admin SDK
  - server code acting as the current cookie-authenticated user -> SSR SDK
- Follow the existing \`flarebase\` entry points and their type declarations.
- Prefer local contracts over guesses:
  - \`flarebase.config.ts\`
  - \`functions/\`
  - \`package.json\` scripts
  - the installed package's exports and type declarations
- Never expose service keys in browser, mobile, desktop, or game client code.
- Read \`node_modules/@eslizn/flarebase/README.md\` for access rules, hooks, and runtime behavior of this installed version.
${FLAREBASE_GUIDANCE_END}
`;

const FLAREBASE_COPILOT_GUIDANCE = `${FLAREBASE_GUIDANCE_START}
# FlareBase Copilot Instructions

- Inspect \`flarebase.config.ts\`, \`functions/\`, and the imported \`flarebase/*\` entry points before generating code.
- Choose the SDK by trust boundary:
  - browser or other untrusted client -> client/web SDK
  - trusted backend with Service Keys -> admin SDK
  - server code acting as the current cookie-authenticated user -> SSR SDK
- Consult the installed package's exports and type declarations for API contracts.
- Never place service keys in shipped client code.
- Read \`node_modules/@eslizn/flarebase/README.md\` for access rules, hooks, and runtime behavior of this installed version.
${FLAREBASE_GUIDANCE_END}
`;

function buildProjectRunner(packageName: string): string {
  return `import { run } from '${packageName}/tooling';\n`
    + 'process.exitCode = await run(process.argv.slice(2));\n';
}

function hasInstalledFramework(projectDir: string, packageName: string): boolean {
  try {
    createRequire(join(projectDir, 'package.json')).resolve(`${packageName}/package.json`);
    return true;
  } catch {
    return false;
  }
}

function buildPackageJsonObject(
  name: string,
  frameworkPkg?: FrameworkPackageSpec,
  localEntry?: string,
) {
  const run = localEntry ? 'node -- "' + localEntry + '"' : 'node -- scripts/flarebase.mjs';
  return {
    name,
    private: true,
    type: 'module',
    scripts: {
      flarebase: run,
      dev: run + ' dev',
      deploy: run + ' deploy',
      typegen: run + ' typegen',
    },
    engines: { node: `>=${MIN_NODE_VERSION}` },
    ...(frameworkPkg ? { dependencies: { [frameworkPkg.name]: frameworkPkg.spec } } : {}),
  };
}

function ensureScaffoldPackageJson(
  packageJsonPath: string,
  generated: ReturnType<typeof buildPackageJsonObject>,
): boolean {
  const existing = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as Record<string, unknown>;
  const before = JSON.stringify(existing);
  existing.name ??= generated.name;
  existing.private ??= generated.private;
  existing.type ??= generated.type;
  const scripts = ensureStringMap(existing, 'scripts');
  for (const [key, value] of Object.entries(generated.scripts)) {
    // Rewrite only the old generated command, not user-defined scripts.
    if (scripts[key] === undefined || scripts[key] === value.replace('node -- ', 'node ')) {
      scripts[key] = value;
    }
  }
  const engines = ensureStringMap(existing, 'engines');
  if (engines.node == null || engines.node === '>=22.0.0') {
    engines.node = generated.engines.node;
  }
  if (generated.dependencies) {
    const existingDeps = ensureStringMap(existing, 'dependencies');
    for (const [depName, depSpec] of Object.entries(generated.dependencies)) {
      existingDeps[depName] ??= depSpec;
    }
  }

  if (JSON.stringify(existing) === before) return false;
  writeFileSync(packageJsonPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
  return true;
}

function ensureScaffoldGitignore(gitignorePath: string): boolean {
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, GITIGNORE_TEMPLATE, 'utf-8');
    return true;
  }

  const existing = readFileSync(gitignorePath, 'utf-8');
  const existingRules = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
  const missingRules = GITIGNORE_RULES.filter((rule) =>
    !existingRules.has(rule) || (rule === '!.env.example' && !existingRules.has('.env.*')),
  );

  if (missingRules.length === 0) {
    return false;
  }

  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  writeFileSync(gitignorePath, `${existing}${prefix}${missingRules.join('\n')}\n`, 'utf-8');
  return true;
}

function logManagedMarkdownStatus(fileLabel: string, status: 'created' | 'updated' | 'unchanged'): void {
  console.log(
    status === 'created' || status === 'updated' ? chalk.green('  ✓') : chalk.yellow('  ⏭'),
    status === 'created'
      ? fileLabel
      : status === 'updated'
        ? `${fileLabel} (updated)`
        : `${fileLabel} (already exists)`,
  );
}

function ensureScaffoldManagedMarkdown(
  filePath: string,
  block: string,
): 'created' | 'updated' | 'unchanged' {
  const normalizedBlock = block.endsWith('\n') ? block : `${block}\n`;
  mkdirSync(dirname(filePath), { recursive: true });

  if (!existsSync(filePath)) {
    writeFileSync(filePath, normalizedBlock, 'utf-8');
    return 'created';
  }

  const existing = readFileSync(filePath, 'utf-8');
  const next = upsertManagedBlock(existing, normalizedBlock);

  if (next === existing) {
    return 'unchanged';
  }

  writeFileSync(filePath, next, 'utf-8');
  return 'updated';
}

function upsertManagedBlock(existing: string, block: string): string {
  const startIndex = existing.indexOf(FLAREBASE_GUIDANCE_START);
  const endIndex = existing.indexOf(FLAREBASE_GUIDANCE_END);

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const before = existing.slice(0, startIndex);
    const after = existing.slice(endIndex + FLAREBASE_GUIDANCE_END.length);
    return `${before}${block}${after.startsWith('\n') || after.length === 0 ? '' : '\n'}${after}`;
  }

  if (existing.length === 0) {
    return block;
  }

  const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${separator}${block}`;
}

function ensureStringMap(
  target: Record<string, unknown>,
  key: string,
): Record<string, string> {
  const current = target[key];
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    return current as Record<string, string>;
  }

  const next: Record<string, string> = {};
  target[key] = next;
  return next;
}
