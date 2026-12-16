/**
 * `npm run flarebase -- plugins` — Plugin management commands.
 *
 * With explicit import pattern, plugin info comes from flarebase.config.ts
 * rather than node_modules scanning.
 */
import { Command } from 'commander';
import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import chalk from 'chalk';
import { raiseCliError } from '../lib/agent-contract.js';
import { isJson } from '../lib/cli-context.js';
import { loadConfigSafe } from '../lib/load-config.js';


export const pluginsCommand = new Command('plugins').description('Plugin management');

function formatTemplate(template: Record<string, unknown>): string[] {
  return JSON.stringify(template, null, 2)
    .split('\n')
    .map((line) => chalk.dim(`      ${line}`));
}

// ─── flarebase plugins list ───

pluginsCommand
  .command('list')
  .description('List installed FlareBase plugins')
  .action(async () => {
    const projectDir = resolve('.');
    const configPath = ['flarebase.config.ts', 'flarebase.config.js']
      .map((file) => join(projectDir, file))
      .find((file) => existsSync(file));

    if (!configPath) {
      raiseCliError({
        code: 'config_not_found',
        message: 'flarebase.config.ts or flarebase.config.js not found.',
        hint: 'Run `npx @eslizn/flarebase init` or run this command from your project directory.',
      });
    }

    try {
      const config = loadConfigSafe(configPath, projectDir);
      const plugins = Array.isArray(config.plugins) ? config.plugins : [];

      if (isJson()) {
        console.log(JSON.stringify({
          status: 'success',
          plugins: plugins.map((plugin) => ({
            name: plugin.name,
            ...(plugin.version ? { version: plugin.version } : {}),
            ...(plugin.pluginApiVersion ? { pluginApiVersion: plugin.pluginApiVersion } : {}),
            ...(plugin.tables ? { tables: Object.keys(plugin.tables) } : {}),
            ...(plugin.functions ? { functions: Object.keys(plugin.functions) } : {}),
            ...(plugin.hooks ? { hooks: Object.keys(plugin.hooks) } : {}),
          })),
        }));
        return;
      }

      if (plugins.length === 0) {
        console.log(chalk.dim('No FlareBase plugins configured.'));
        console.log();
        console.log(chalk.dim('Add plugins to flarebase.config.ts:'));
        console.log(chalk.dim("  import { myPlugin } from 'my-plugin';"));
        console.log(chalk.dim('  export default defineConfig({'));
        console.log(chalk.dim('    plugins: [ myPlugin({ ... }) ],'));
        console.log(chalk.dim('  });'));
        return;
      }

      console.log(chalk.blue(`📦 ${plugins.length} plugin(s) configured:\n`));

      for (const plugin of plugins) {
        const versionStr = plugin.version ? chalk.dim(` v${plugin.version}`) : '';
        const apiVersionStr = plugin.pluginApiVersion
          ? chalk.dim(` api v${plugin.pluginApiVersion}`)
          : '';
        console.log(
          `  ${chalk.green('•')} ${chalk.bold(plugin.name)}${versionStr}${apiVersionStr}`,
        );
        if (plugin.manifest?.description) {
          console.log(`    ${chalk.dim(plugin.manifest.description)}`);
        }

        if (plugin.tables) {
          const tableNames = Object.keys(plugin.tables);
          console.log(`    Tables: ${tableNames.map((t: string) => chalk.cyan(t)).join(', ')}`);
        }

        if (plugin.functions) {
          const funcNames = Object.keys(plugin.functions);
          console.log(`    Functions: ${funcNames.map((f: string) => chalk.cyan(f)).join(', ')}`);
        }

        if (plugin.hooks) {
          const hookEvents = Object.keys(plugin.hooks);
          console.log(`    Hooks: ${hookEvents.map((h: string) => chalk.dim(h)).join(', ')}`);
        }

        if (plugin.manifest?.configTemplate) {
          console.log('    Config Template:');
          for (const line of formatTemplate(plugin.manifest.configTemplate)) {
            console.log(line);
          }
        }

        if (plugin.manifest?.docsUrl) {
          console.log(`    Docs: ${chalk.blue(plugin.manifest.docsUrl)}`);
        }

        console.log();
      }
    } catch (error) {
      raiseCliError({
        code: 'config_load_failed',
        message: error instanceof Error ? error.message : String(error),
        hint: 'Check for syntax errors or missing dependencies in your flarebase config.',
      });
    }
  });
