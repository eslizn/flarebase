import { Command } from 'commander';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { isJson } from '../lib/cli-context.js';
import { raiseCliError } from '../lib/agent-contract.js';
import { findAppProjectRoot } from '../lib/app-bundle.js';
import { readFrameworkDependency } from '../lib/project-runtime.js';

/**
 * `npm run flarebase -- create-plugin <name>` — Scaffold a new FlareBase plugin project.
 * Templates from packages/cli/src/templates/plugin/.
 */

const ALLOWED_CLIENT_LANGS = new Set(['js']);

function assertContainedPath(rootDir: string, candidatePath: string, label: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(resolvedRoot + sep)) {
    throw new Error(`Invalid ${label}: path escapes target directory.`);
  }
  return resolvedCandidate;
}

function displayRelPath(baseDir: string, targetPath: string): string {
  return relative(resolve(baseDir), resolve(targetPath)) || '.';
}

function readTemplate(templateDir: string, relativePath: string): string {
  const fullPath = assertContainedPath(templateDir, join(templateDir, relativePath + '.tmpl'), 'template path');
  if (existsSync(fullPath)) {
    return readFileSync(fullPath, 'utf-8');
  }
  // Fallback: try without .tmpl extension
  const plainPath = assertContainedPath(templateDir, join(templateDir, relativePath), 'template path');
  if (existsSync(plainPath)) {
    return readFileSync(plainPath, 'utf-8');
  }
  throw new Error(`Template not found: ${relativePath}`);
}

function applyVariables(content: string, vars: Record<string, string>): string {
  let result = content;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, () => value);
  }
  return result;
}

/** Write a file only if it doesn't already exist. Returns true if written. */
function safeWrite(filePath: string, content: string): 'created' | 'skipped' {
  if (existsSync(filePath)) {
    return 'skipped';
  }
  writeFileSync(filePath, content, 'utf-8');
  return 'created';
}

/** Convert a plugin name to a valid camelCase JS/TS identifier */
function toCamelCase(name: string): string {
  const baseName = name.replace(/^@[^/]+\//, '');
  const parts = baseName.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  if (parts.length === 0) return 'plugin';
  const camel = parts
    .map((part, index) => {
      const normalized = index === 0 ? part.charAt(0).toLowerCase() + part.slice(1) : part.charAt(0).toUpperCase() + part.slice(1);
      return normalized;
    })
    .join('');
  return /^[0-9]/.test(camel) ? `_${camel}` : camel;
}

/** Convert a plugin name to a valid PascalCase JS/TS identifier */
function toPascalCase(name: string): string {
  const camel = toCamelCase(name);
  const first = camel.startsWith('_') ? camel.slice(1) : camel;
  const pascal = first.charAt(0).toUpperCase() + first.slice(1);
  return /^[0-9]/.test(pascal) ? `Plugin${pascal}` : pascal;
}

export const createPluginCommand = new Command('create-plugin')
  .description('Create a new FlareBase plugin project')
  .argument('<name>', 'Plugin name (e.g. my-plugin or @scope/my-plugin)')
  .option('--with-client [langs]', 'Include client SDKs (js, or "all")')
  .option('--force', 'Overwrite existing files')
  .action((name: string, options: { withClient?: string | boolean; force?: boolean }) => {
    try {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
        throw new Error('Use an npm package name, such as my-plugin or @scope/my-plugin.');
      }
      const cwd = resolve('.');
      const unscopedName = name.replace(/^@[^/]+\//, '');
      const outputDir = assertContainedPath(cwd, join(cwd, unscopedName), 'plugin directory');
      const force = !!options.force;
      const created: string[] = [];
      const skippedPaths: string[] = [];
      const warnings: string[] = [];

      if (!isJson()) {
        console.log(chalk.blue('⚡'), `Creating FlareBase plugin: ${chalk.cyan(name)}`);
        console.log();
      }

      const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string };
      const dependency = readFrameworkDependency(findAppProjectRoot())
        ?? `git+https://github.com/eslizn/flarebase.git#v${version}`;
      const vars: Record<string, string> = {
        PLUGIN_NAME: name,
        PLUGIN_NAME_CAMEL: toCamelCase(name),
        PLUGIN_NAME_PASCAL: toPascalCase(name),
        PLUGIN_DESCRIPTION: `${name} functionality`,
        FLAREBASE_DEPENDENCY: JSON.stringify(dependency),
        FLAREBASE_VERSION: version,
      };

      const __filename = fileURLToPath(import.meta.url);
      const __dirname = dirname(__filename);
      const templateDir = join(__dirname, '..', 'templates', 'plugin');
      const srcTemplateDir = join(__dirname, '..', '..', 'src', 'templates', 'plugin');
      const resolvedTemplateDir = existsSync(templateDir) ? templateDir : srcTemplateDir;

      const serverDir = join(outputDir, 'server');
      mkdirSync(join(serverDir, 'src'), { recursive: true });

      const templateFiles: Array<{ template: string; output: string }> = [
        { template: 'npmrc', output: join(serverDir, '.npmrc') },
        { template: 'server/package.json', output: join(serverDir, 'package.json') },
        { template: 'server/src/index.ts', output: join(serverDir, 'src', 'index.ts') },
        { template: 'server/tsconfig.json', output: join(serverDir, 'tsconfig.json') },
        { template: 'README.md', output: join(outputDir, 'README.md') },
      ];

      const writeRenderedTemplate = (template: string, output: string, fallbackPlaceholder = false) => {
        const containedOutput = assertContainedPath(outputDir, output, 'output path');
        try {
          const content = readTemplate(resolvedTemplateDir, template);
          const rendered = applyVariables(content, vars);

          if (force) {
            writeFileSync(containedOutput, rendered, 'utf-8');
            created.push(containedOutput);
            if (!isJson()) {
              console.log(chalk.green('✓'), `Created ${displayRelPath(cwd, containedOutput)}`);
            }
            return;
          }

          const result = safeWrite(containedOutput, rendered);
          if (result === 'created') {
            created.push(containedOutput);
            if (!isJson()) {
              console.log(chalk.green('✓'), `Created ${displayRelPath(cwd, containedOutput)}`);
            }
          } else {
            skippedPaths.push(containedOutput);
            if (!isJson()) {
              console.log(chalk.yellow('⏭'), `Skipped ${displayRelPath(cwd, containedOutput)} (already exists)`);
            }
          }
        } catch (err) {
          if (!fallbackPlaceholder) {
            const warning = `Failed to create ${template}: ${(err as Error).message}`;
            warnings.push(warning);
            if (!isJson()) {
              console.error(chalk.yellow('⚠'), warning);
            }
            return;
          }

          const placeholder = `// ${template} - template not found\n`;
          if (force || !existsSync(containedOutput)) {
            writeFileSync(containedOutput, placeholder, 'utf-8');
            created.push(containedOutput);
            const warning = `Created placeholder for ${template}`;
            warnings.push(warning);
            if (!isJson()) {
              console.log(chalk.yellow('⚠'), warning);
            }
          } else {
            skippedPaths.push(containedOutput);
            if (!isJson()) {
              console.log(chalk.yellow('⏭'), `Skipped placeholder ${displayRelPath(cwd, containedOutput)} (already exists)`);
            }
          }
        }
      };

      for (const { template, output } of templateFiles) {
        writeRenderedTemplate(template, output);
      }

      if (options.withClient) {
        const requestedLangs = options.withClient === true || options.withClient === 'all'
          ? ['js']
          : String(options.withClient).split(',').map((item) => item.trim()).filter(Boolean);
        for (const lang of requestedLangs) {
          if (!ALLOWED_CLIENT_LANGS.has(lang)) {
            throw new Error(`Unsupported --with-client target '${lang}'. Supported targets: js, all.`);
          }
          const clientDir = assertContainedPath(outputDir, join(outputDir, 'client', lang), 'client directory');
          mkdirSync(join(clientDir, 'src'), { recursive: true });

          const clientTemplates: Array<{ template: string; output: string }> = [
            { template: 'npmrc', output: join(clientDir, '.npmrc') },
            { template: `client/${lang}/package.json`, output: join(clientDir, 'package.json') },
            { template: `client/${lang}/src/index.ts`, output: join(clientDir, 'src', 'index.ts') },
            { template: `client/${lang}/tsconfig.json`, output: join(clientDir, 'tsconfig.json') },
          ];

          for (const { template, output } of clientTemplates) {
            writeRenderedTemplate(template, output, true);
          }
        }
      }

      const relativeOutputDir = displayRelPath(cwd, outputDir);
      const nextSteps = [
        `cd ${relativeOutputDir}`,
        'cd server && npm install',
        'Edit server/src/index.ts to define tables, functions, and hooks',
        'npm run build',
        `npm install ../${unscopedName}/server`,
        `Import ${vars.PLUGIN_NAME_CAMEL}Plugin in flarebase.config.ts and add it to plugins`,
        'npm run flarebase -- deploy',
      ];

      if (isJson()) {
        console.log(JSON.stringify({
          status: 'success',
          plugin: {
            name,
            outputDir,
            created,
            skipped: skippedPaths,
            warnings,
          },
          nextSteps,
        }));
        return;
      }

      console.log();

      if (skippedPaths.length > 0) {
        console.log(chalk.yellow('ℹ'), `${skippedPaths.length} file(s) skipped (already exist). Use ${chalk.cyan('--force')} to overwrite.`);
        console.log();
      }

      console.log(chalk.green('✅'), 'Plugin created! Next steps:');
      console.log();
      console.log(chalk.dim('  1. cd'), chalk.cyan(relativeOutputDir));
      console.log(chalk.dim('  2.'), chalk.cyan('cd server && npm install'));
      console.log(chalk.dim('  3.'), 'Edit', chalk.cyan('server/src/index.ts'), 'to define tables, functions, and hooks');
      console.log(chalk.dim('  4.'), chalk.cyan('npm run build'));
      console.log(chalk.dim('  5.'), 'In your FlareBase project:');
      console.log(chalk.dim('     '), chalk.cyan(`npm install ../${name.replace(/^@[^/]+\//, '')}/server`));
      console.log(chalk.dim('  6.'), 'Add to', chalk.cyan('flarebase.config.ts') + ':');
      console.log(chalk.dim('     '), chalk.cyan(`import { ${vars.PLUGIN_NAME_CAMEL}Plugin } from '${name}';`));
      console.log(chalk.dim('     '), chalk.cyan(`plugins: [ ${vars.PLUGIN_NAME_CAMEL}Plugin({ apiKey: '...' }) ]`));
      console.log(chalk.dim('  7.'), chalk.cyan('npm run flarebase -- deploy'));
      console.log();
    } catch (error) {
      raiseCliError({
        code: 'create_plugin_failed',
        message: error instanceof Error ? error.message : 'Plugin scaffolding failed.',
        hint: 'Check that the target directory is writable and the plugin templates are available in this CLI build.',
      });
    }
  });
