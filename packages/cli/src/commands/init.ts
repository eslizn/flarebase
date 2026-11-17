import { Command } from 'commander';
import { randomBytes } from 'node:crypto';
import { copyFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { findAppProjectRoot } from '../lib/app-bundle.js';
import { readFrameworkDependency } from '../lib/project-runtime.js';
import { deriveProjectSlug, ensureLocalWranglerToml, ensureRuntimeScaffold } from '../lib/runtime-scaffold.js';

/**
 * `flarebase init [dir]` — Project scaffolding.
 * Creates flarebase.config.ts, functions/ directory, env files, and .gitignore.
 */
export const initCommand = new Command('init')
  .description('Initialize a new FlareBase project')
  .argument('[dir]', 'Project directory', '.')
  .option('--no-dev', 'Skip automatically starting the dev server after scaffolding')
  .option('--open', 'Open the Admin Dashboard when auto-starting the dev server')
  .action(async (dir: string, options: { dev: boolean; open: boolean }) => {
    const projectDir = resolve(dir);
    const dependency = readFrameworkDependency(projectDir)
      ?? readFrameworkDependency(findAppProjectRoot());
    const localEntry = dependency ? undefined : relative(
      projectDir,
      fileURLToPath(new URL('../../dist/index.js', import.meta.url)),
    ).replace(/\\/g, '/');
    const installed = !dependency || hasInstalledFramework(projectDir);
    const configImport = dependency ? 'flarebase' : '@flarebase/shared';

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

    // Create .env.development for local development secrets
    const envDevPath = join(projectDir, '.env.development');
    if (!existsSync(envDevPath)) {
      const devUserSecret = generateDevSecret();
      const devAdminSecret = generateDevSecret();
      writeFileSync(
        envDevPath,
        ENV_DEVELOPMENT_TEMPLATE
          .replace('JWT_USER_SECRET=', `JWT_USER_SECRET=${devUserSecret}`)
          .replace('JWT_ADMIN_SECRET=', `JWT_ADMIN_SECRET=${devAdminSecret}`),
        { encoding: 'utf-8', mode: 0o600 },
      );
      console.log(chalk.green('  ✓'), '.env.development (JWT secrets auto-generated)');

      // Also save to .flarebase/secrets.json for local key management
      const flarebaseDir = join(projectDir, '.flarebase');
      const secretsJsonPath = join(flarebaseDir, 'secrets.json');
      if (!existsSync(flarebaseDir)) mkdirSync(flarebaseDir, { recursive: true });
      writeFileSync(
        secretsJsonPath,
        JSON.stringify({ JWT_USER_SECRET: devUserSecret, JWT_ADMIN_SECRET: devAdminSecret }, null, 2),
        { encoding: 'utf-8', mode: 0o600 },
      );
      chmodSync(secretsJsonPath, 0o600);
    }

    // Create example env files (committed to repo for onboarding)
    const envDevExamplePath = join(projectDir, '.env.development.example');
    if (!existsSync(envDevExamplePath)) {
      writeFileSync(envDevExamplePath, ENV_DEVELOPMENT_TEMPLATE);
      console.log(chalk.green('  ✓'), '.env.development.example');
    }

    const envReleaseExamplePath = join(projectDir, '.env.release.example');
    if (!existsSync(envReleaseExamplePath)) {
      writeFileSync(envReleaseExamplePath, ENV_RELEASE_TEMPLATE);
      console.log(chalk.green('  ✓'), '.env.release.example');
    }

    const packageJsonPath = join(projectDir, 'package.json');
    const generated = buildPackageJsonObject(deriveProjectSlug(projectDir), dependency, localEntry);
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

    if (dependency) {
      const scriptsDir = join(projectDir, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      const runnerPath = join(scriptsDir, 'flarebase.mjs');
      if (!existsSync(runnerPath)) writeFileSync(runnerPath, PROJECT_RUNNER);
      const npmrcPath = join(projectDir, '.npmrc');
      if (!existsSync(npmrcPath)) writeFileSync(npmrcPath, 'allow-git=root\n');
    }

    for (const file of ['Dockerfile', '.dockerignore']) {
      const source = fileURLToPath(new URL(`../templates/${file}`, import.meta.url));
      const destination = join(projectDir, file);
      if (!existsSync(destination) && existsSync(source)) copyFileSync(source, destination);
    }

    const wranglerPath = join(projectDir, 'wrangler.toml');
    if (!existsSync(wranglerPath)) {
      ensureLocalWranglerToml(projectDir);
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
    if (!options.dev || !installed) {
      if (!installed) console.log('Run npm install to install the pinned FlareBase package.');
      console.log('Edit flarebase.config.ts and run npm run dev to open /admin.');
      console.log('Use npm run deploy for Cloudflare or npm run docker:build for Docker.');
      return;
    }

    // Run dev in the project directory (same process, no redundant npx spawn)
    process.chdir(projectDir);
    const { devCommand } = await import('./dev.js');
    const devArgs = options.open ? ['--open'] : [];
    await devCommand.parseAsync(devArgs, { from: 'user' });
  });

function generateDevSecret(): string {
  return randomBytes(32).toString('hex');
}

// ─── Templates ───

const CONFIG_TEMPLATE = `import { defineConfig } from '@flarebase/shared';
import { rateLimiting } from './config/rate-limits';

export default defineConfig({
  // release: false (default) — access policies are bypassed during development.
  // Set release: true before production deployment to enable deny-by-default access.

  databases: {
    // Add your first DB block here, for example:
    // app: {
    //   tables: {
    //     posts: {
    //       schema: {
    //         title: { type: 'string', required: true },
    //         content: { type: 'text' },
    //       },
    //     },
    //   },
    // },
  },

  // Optional rooms use handlers.lifecycle / handlers.actions / handlers.timers:
  // rooms: {
  //   game: {
  //     maxPlayers: 8,
  //     handlers: {
  //       lifecycle: {
  //         onCreate(room) {
  //           room.setSharedState(() => ({ status: 'waiting' }));
  //         },
  //       },
  //       actions: {
  //         PING: (_payload, room) => {
  //           room.broadcast('PONG', { at: Date.now() });
  //         },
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
  '.env.development',
  '.env.release',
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
${FLAREBASE_GUIDANCE_END}
`;

const PROJECT_RUNNER = "import { run } from 'flarebase/tooling';\n"
  + "process.exitCode = await run(process.argv.slice(2));\n";

function hasInstalledFramework(projectDir: string): boolean {
  try {
    createRequire(join(projectDir, 'package.json')).resolve('flarebase/package.json');
    return true;
  } catch {
    return false;
  }
}

function buildPackageJsonObject(name: string, dependency?: string, localEntry?: string) {
  const run = localEntry ? 'node "' + localEntry + '"' : 'node scripts/flarebase.mjs';
  return {
    name,
    private: true,
    type: 'module',
    scripts: {
      flarebase: run,
      dev: run + ' dev',
      deploy: run + ' deploy',
      typegen: run + ' typegen',
      'docker:build': run + ' docker build',
      'docker:run': run + ' docker run',
    },
    engines: { node: '>=22.0.0' },
    ...(dependency ? { dependencies: { flarebase: dependency } } : {}),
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
    scripts[key] ??= value;
  }
  ensureStringMap(existing, 'engines').node ??= generated.engines.node;
  if (generated.dependencies) {
    ensureStringMap(existing, 'dependencies').flarebase ??= generated.dependencies.flarebase;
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
  const missingRules = GITIGNORE_RULES.filter((rule) => !existingRules.has(rule));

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

const ENV_DEVELOPMENT_TEMPLATE = `# FlareBase Development Environment Variables
# This file is git-ignored. Copy from .env.development.example to get started.
#
# JWT secrets below are auto-generated by FlareBase project scaffolding.
# Add any development/test API keys below.

JWT_USER_SECRET=
JWT_ADMIN_SECRET=

# Example: Stripe test keys
# STRIPE_SECRET_KEY=sk_test_...
# STRIPE_WEBHOOK_SECRET=whsec_...

# Example: Email provider (Resend, etc.)
# EMAIL_API_KEY=re_test_...
`;

const ENV_RELEASE_TEMPLATE = `# FlareBase Production Environment Variables
# This file is git-ignored. Copy from .env.release.example to get started.
#
# On \`flarebase deploy\`, these are auto-synced to Cloudflare Secrets.
# SERVICE_KEY is auto-managed by the deploy pipeline — do not include it here.

JWT_USER_SECRET=
JWT_ADMIN_SECRET=

# Database provider connection strings (only if using provider: 'neon' or 'postgres')
# DB_POSTGRES_SHARED_URL=postgres://user:pass@host/db?sslmode=require

# Example: Stripe live keys
# STRIPE_SECRET_KEY=sk_live_...
# STRIPE_WEBHOOK_SECRET=whsec_...

# Example: Email provider (Resend, etc.)
# EMAIL_API_KEY=re_...
`;
