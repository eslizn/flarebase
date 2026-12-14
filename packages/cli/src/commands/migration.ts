import { Command } from 'commander';
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import { raiseCliError } from '../lib/agent-contract.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import { resolveDatabaseTables, type FlareBaseConfig } from '@flarebase/shared';
import { loadConfigSafe } from '../lib/load-config.js';

/** Version one is the implicit baseline of an already initialized table. */
function getMaxMigrationVersion(configPath: string, tableName: string): number {
  const config = loadConfigSafe(configPath, path.dirname(configPath)) as FlareBaseConfig;
  const tables = resolveDatabaseTables(config);
  if (!Object.hasOwn(tables, tableName)) {
    raiseCliError({
      code: 'migration_table_not_found',
      message: `Unknown business table '${tableName}'.`,
      hint: 'Use a table declared in database.tables or omit --table for a generic snippet.',
    });
  }
  return Math.max(1, ...(tables[tableName].migrations ?? []).map(migration => migration.version));
}

function resolveConfigPath(cwd: string): string | null {
  for (const name of ['flarebase.config.ts', 'flarebase.config.js']) {
    const p = path.join(cwd, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}


/** Generate a migration skeleton snippet string. */
function generateMigrationSnippet(
  version: number,
  name: string,
  tableName?: string,
): string {
  return `{
  version: ${version},
  description: ${JSON.stringify(name)},
  up: \`
    -- Write your SQL migration here
    -- Supported DDL: ALTER TABLE, CREATE INDEX, DROP COLUMN (SQLite 3.35.0+)
    -- RENAME COLUMN (SQLite 3.25.0+)
    -- Example:
    -- ALTER TABLE ${tableName ?? 'your_table'} ADD COLUMN newField TEXT DEFAULT '';
  \`,
},`;
}

/** Exported for testing */
export const _internals = { getMaxMigrationVersion, resolveConfigPath, generateMigrationSnippet };

// ─── Command ───

export const migrationCommand = new Command('migration')
  .alias('mg')
  .description('Manage schema migrations');

migrationCommand
  .command('create <name>')
  .description('Generate a migration skeleton snippet')
  .option('-c, --table <name>', 'Target table name')
  .action((name: string, options: { table?: string }) => {
    const cwd = process.cwd();
    const configPath = resolveConfigPath(cwd);

    if (!configPath) {
      raiseCliError({
        code: 'migration_config_not_found',
        message: 'flarebase.config.ts not found. Run this command from your FlareBase project root.',
      });
    }

    const tableName = options.table;
    const nextVersion = tableName ? getMaxMigrationVersion(configPath, tableName) + 1 : 2;
    const snippet = generateMigrationSnippet(nextVersion, name, tableName);

    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        version: nextVersion,
        table: tableName ?? null,
        snippet,
      }));
      return;
    }

    if (isQuiet()) {
      console.log(snippet);
      return;
    }

    if (tableName) {
      console.log(`📋 Table "${tableName}" — current max version: ${nextVersion - 1}`);
    } else {
      console.log('📋 No table specified. Generating generic skeleton.');
      console.log('   Use --table <name> for auto version numbering.');
    }
    console.log(`\n✅ Migration snippet (version ${nextVersion}):\n`);
    console.log('Add this to your flarebase.config.ts → database.tables.' +
      `${tableName ?? '<tableName>'} → migrations:\n`);
    console.log('```typescript');
    console.log(snippet);
    console.log('```');

    console.log('\n📝 Reminder: SQLite DDL support varies by version:');
    console.log('   • RENAME COLUMN — SQLite 3.25.0+ (Cloudflare: ✅)');
    console.log('   • DROP COLUMN   — SQLite 3.35.0+ (Cloudflare: ✅)');
    console.log(
      '   • Recommended: Use 2-step migration for destructive changes',
    );
    console.log('     (ADD new → update code → DROP old)');
  });

// migrate warm (not yet implemented — hidden from help)
migrationCommand
  .command('warm', { hidden: true })
  .description('Batch warming for Isolated DO migrations')
  .action(() => {
    console.log(chalk.yellow('⚠'), 'This feature is not yet implemented.');
    console.log('   Each Durable Object applies migrations lazily on first request.');
    console.log('   Batch warming will be available in a future release.');
  });
