import { Command } from 'commander';
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import { materializeConfig, resolveDatabaseTables, type FlareBaseConfig, type PluginInstance } from '@flarebase/shared';
import { raiseCliError } from '../lib/agent-contract.js';
import { spin } from '../lib/spinner.js';
import { isJson, isQuiet } from '../lib/cli-context.js';
import { loadConfigSafe } from '../lib/load-config.js';

// ─── FieldType → TypeScript type mapping ───

const FIELD_TYPE_MAP: Record<string, string> = {
  string: 'string',
  text: 'string',
  number: 'number',
  boolean: 'boolean',
  datetime: 'string',
  json: 'unknown',
};

// ─── Config types (subset for typegen) ───

interface SchemaField {
  type: string;
  required?: boolean;
  references?: string | { table: string };
  enum?: string[];
}

interface TableConfig {
  schema?: Record<string, SchemaField | false>;
}

interface PrimaryDatabase {
  tables?: Record<string, TableConfig>;
}

interface ParsedConfig {
  database?: PrimaryDatabase;
  plugins?: PluginInstance[];
}

// ─── Config loading ───


/**
 * Resolve the config path. Checks for flarebase.config.ts and flarebase.config.js.
 */
function resolveConfigPath(cwd: string): string | null {
  for (const name of ['flarebase.config.ts', 'flarebase.config.js']) {
    const p = path.join(cwd, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Typegen must fully evaluate flarebase.config.ts so invalid legacy syntax
 * fails loudly instead of being silently dropped by regex fallback.
 */
function loadConfig(configPath: string, cwd: string): ParsedConfig {
  return materializeConfig(loadConfigSafe(configPath, cwd) as FlareBaseConfig);
}

// ─── Type Generation ───

function sanitizeDocComment(value: string): string {
  return value.replace(/\*\//g, '*\\/').replace(/[\r\n]+/g, ' ');
}

function sanitizeLineComment(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

function toPascalCase(s: string): string {
  const parts = splitIdentifierParts(s);
  if (parts.length === 0) return 'Table';
  const normalized = [...parts];
  normalized[normalized.length - 1] = singularizeWord(normalized[normalized.length - 1]);
  const pascal = normalized
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(pascal) ? pascal : `Table${pascal}`;
}

function splitIdentifierParts(value: string): string[] {
  return value
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => part.split(/(?=[A-Z][a-z])|(?<=[a-z0-9])(?=[A-Z])/))
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

function singularizeWord(word: string): string {
  if (word.length <= 3) return word;
  if (/(ss|us|is)$/.test(word)) return word;
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`;
  if (/(xes|zes|ches|shes|ses)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s')) return word.slice(0, -1);
  return word;
}

function isTsIdentifier(name: string): boolean {
  return /^[$A-Z_a-z][$\w]*$/.test(name);
}

function renderPropertyName(name: string): string {
  return isTsIdentifier(name) ? name : JSON.stringify(name);
}

function getReferenceLabel(reference: SchemaField['references']): string | null {
  if (!reference) return null;
  if (typeof reference === 'string') return reference;
  if (typeof reference.table === 'string' && reference.table.length > 0) return reference.table;
  return null;
}

const SYSTEM_FIELD_DEFINITIONS: Array<{
  name: 'id' | 'createdAt' | 'updatedAt';
  comment: string;
  tsType: string;
}> = [
  { name: 'id', comment: '  /** System-generated unique ID */', tsType: 'string' },
  { name: 'createdAt', comment: '  /** ISO 8601 creation timestamp */', tsType: 'string' },
  { name: 'updatedAt', comment: '  /** ISO 8601 last-update timestamp */', tsType: 'string' },
];

function generateInterface(name: string, typeName: string, config: TableConfig): string {
  const lines: string[] = [];
  lines.push(`/** Table: ${sanitizeDocComment(name)} */`);
  lines.push(`export interface ${typeName} {`);

  for (const sysField of SYSTEM_FIELD_DEFINITIONS) {
    const override = config.schema && Object.prototype.hasOwnProperty.call(config.schema, sysField.name)
      ? config.schema[sysField.name]
      : undefined;
    if (override !== undefined) continue;
    lines.push(sysField.comment);
    lines.push(`  ${sysField.name}: ${sysField.tsType};`);
  }

  if (config.schema) {
    for (const [fieldName, fieldDef] of Object.entries(config.schema)) {
      if (fieldDef === false) continue;
      const tsType = FIELD_TYPE_MAP[fieldDef.type] ?? 'unknown';
      const optional = fieldDef.required ? '' : '?';
      const referenceLabel = getReferenceLabel(fieldDef.references);
      const refComment = referenceLabel ? ` // references → ${sanitizeLineComment(referenceLabel)}` : '';
      const enumComment = fieldDef.enum ? ` // enum: ${sanitizeLineComment(fieldDef.enum.join(' | '))}` : '';
      lines.push(`  ${renderPropertyName(fieldName)}${optional}: ${tsType};${refComment}${enumComment}`);
    }
  }

  lines.push(`}`);
  return lines.join('\n');
}

function collectTables(config: ParsedConfig): Record<string, TableConfig> {
  return resolveDatabaseTables(config as FlareBaseConfig);
}

/**
 * Generate full type definitions file from a parsed config.
 * Uses the same primary table catalog as the Worker.
 */
export function generateTypes(config: ParsedConfig): string {
  const lines: string[] = [
    '// ─────────────────────────────────────────────',
    '// Auto-generated by `npm run flarebase -- typegen`',
    '// Do not edit manually.',
    `// Generated at: ${new Date().toISOString()}`,
    '// ─────────────────────────────────────────────',
    '',
  ];

  const allTables = collectTables(config);

  if (Object.keys(allTables).length === 0) {
    lines.push('// No tables found in config.');
    return lines.join('\n');
  }

  const usedTypeNames = new Set<string>();
  const tableTypeNames = new Map<string, string>();
  for (const name of Object.keys(allTables)) {
    const base = toPascalCase(name);
    let candidate = base;
    let suffix = 2;
    while (usedTypeNames.has(candidate)) {
      candidate = `${base}${suffix++}`;
    }
    usedTypeNames.add(candidate);
    tableTypeNames.set(name, candidate);
  }

  for (const [name, tableConfig] of Object.entries(allTables)) {
    lines.push(generateInterface(name, tableTypeNames.get(name)!, tableConfig));
    lines.push('');
  }

  // Type map
  lines.push('/** Table name → Type mapping */');
  lines.push('export interface FlareBaseTables {');
  for (const name of Object.keys(allTables)) {
    lines.push(`  ${renderPropertyName(name)}: ${tableTypeNames.get(name)!};`);
  }
  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

// ─── Command ───

export const typegenCommand = new Command('typegen')
  .alias('tg')
  .description('Generate TypeScript types from flarebase.config.ts schema')
  .option('-o, --output <path>', 'Output file path', 'flarebase.d.ts')
  .action((options: { output: string }) => {
    const cwd = process.cwd();
    const configPath = resolveConfigPath(cwd);

    if (!configPath) {
      raiseCliError({
        code: 'typegen_config_not_found',
        message: 'flarebase.config.ts not found.',
        hint: 'Install FlareBase from Git and run `npm run flarebase -- init --no-dev`.',
      });
    }

    const s = spin(`Reading config: ${path.basename(configPath)}`);

    let config: ParsedConfig;
    try {
      config = loadConfig(configPath, cwd);
    } catch (err) {
      s.fail(`Failed to parse config: ${(err as Error).message}`);
      raiseCliError({
        code: 'typegen_config_parse_failed',
        message: `Failed to parse config: ${(err as Error).message}`,
        hint: 'Make sure flarebase.config.ts exports a valid config object.',
      });
    }

    const tableCount = Object.keys(collectTables(config)).length;

    if (tableCount === 0) {
      s.warn('No tables found in config.');
    } else {
      s.succeed(`Parsed ${tableCount} table(s) from config`);
    }

    const output = generateTypes(config);
    const outputPath = path.resolve(cwd, options.output);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, output, 'utf-8');

    if (isJson()) {
      console.log(JSON.stringify({
        status: 'success',
        tables: tableCount,
        output: options.output,
      }));
    } else if (!isQuiet()) {
      console.log(chalk.green('✅'), `Generated ${tableCount} type(s) → ${options.output}`);
    }
  });
