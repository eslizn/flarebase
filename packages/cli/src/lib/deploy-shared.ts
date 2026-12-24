import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  normalizeCronExpression,
  resolveDatabaseTables,
  type FlareBaseConfig,
} from '@flarebase/shared';
import {
  buildManagedD1DatabaseName,
  extractWranglerWorkerName,
} from './managed-resource-names.js';
import { RESERVED_HOSTED_WORKER_SECRET_NAMES } from './wrangler-secrets.js';
import { parseWranglerResourceConfig } from './cloudflare-wrangler-resources.js';
import { readLocalWranglerConfig } from './wrangler.js';

export interface ProvisionedBinding {
  type: 'kv_namespace' | 'd1_database' | 'vectorize';
  /** User-facing name from config (e.g. 'cache', 'analytics') */
  name: string;
  /** Wrangler binding name (e.g. 'CACHE_KV', 'ANALYTICS_DB') */
  binding: string;
  /** Resource ID from Wrangler (namespace_id, database_id, etc.) */
  id: string;
  /** Actual account-global resource name when it differs from the logical name. */
  resourceName?: string;
  /** Whether this resource should be deleted by project destroy. */
  managed?: boolean;
  /** Whether the resource was created during deploy or already existed. */
  source?: 'created' | 'existing';
}

export interface ProvisionedRateLimitBinding {
  binding: string;
  namespaceId: string;
  limit: number;
  period: 10 | 60;
}

export type FlareBaseRuntimeMode = 'cloudflare' | 'local-development';

export const RUNTIME_PROCESS_ENV_COMPATIBILITY_FLAGS = [
  'nodejs_compat',
  'nodejs_compat_populate_process_env',
];

interface GenerateTempWranglerBaseOptions {
  bindings: ProvisionedBinding[];
  rateLimitBindings?: ProvisionedRateLimitBinding[];
  /** Cloudflare Workers send_email binding required by config.email. */
  sendEmailBinding?: string;
  /** CLI-owned trust boundary for request forwarding headers. */
  runtimeMode?: FlareBaseRuntimeMode;
  /** Additional plain-text [vars] injected into the staged wrangler.toml. */
  extraVars?: Record<string, string>;
  /** Set false to strip FlareBase-managed [assets] when neither admin nor frontend uses them. */
  includeManagedAssets?: boolean;
  /** Compatibility flags required by the generated runtime only. */
  requiredCompatibilityFlags?: string[];
  /** Only a locally managed primary DB is allowed in the flat runtime. */
  requirePrimaryD1?: boolean;
}

export type GenerateTempWranglerTomlOptions =
  | (GenerateTempWranglerBaseOptions & {
      // Preserve any existing [triggers] section from the source wrangler.toml.
      triggerMode?: 'preserve';
      managedCrons?: undefined;
    })
  | (GenerateTempWranglerBaseOptions & {
      // Replace the source [triggers] section with the CLI-managed cron set.
      triggerMode: 'replace';
      managedCrons: string[];
    });

const FLAREBASE_ASSETS_DIRECTORY = '.flarebase/runtime/server/app-assets';
const LEGACY_FLAREBASE_ASSETS_DIRECTORY = '.flarebase/runtime/server/admin-build';
const FLAREBASE_ASSETS_BINDING = 'ASSETS';
const WORKER_BINDING_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_COMPILE_TIME_BUILD_SELECTORS = [
  'FLAREBASE_TEST_BUILD',
  'FLAREBASE_LOCAL_DEV_BUILD',
] as const;

export function isSafeWorkerBindingName(value: unknown): value is string {
  return typeof value === 'string' && WORKER_BINDING_NAME_PATTERN.test(value);
}

function ensureRequiredCompatibilityFlags(
  wranglerToml: string,
  requiredFlags: string[] | undefined,
): { normalized: string; changed: boolean } {
  const required = [...new Set(requiredFlags ?? [])].filter(Boolean);
  if (required.length === 0) {
    return { normalized: wranglerToml, changed: false };
  }

  const firstSection = /^[ \t]*\[/m.exec(wranglerToml);
  const rootEnd = firstSection?.index ?? wranglerToml.length;
  const root = wranglerToml.slice(0, rootEnd);
  const remainder = wranglerToml.slice(rootEnd);
  const assignmentPattern = /^[ \t]*compatibility_flags[ \t]*=[ \t]*\[([\s\S]*?)\]/m;
  const assignment = assignmentPattern.exec(root);
  if (assignment) {
    const existing = [...assignment[1].matchAll(/["']([^"']+)["']/g)]
      .map((match) => match[1]);
    const flags = [...new Set([...existing, ...required])];
    if (required.every((flag) => existing.includes(flag))) {
      return { normalized: wranglerToml, changed: false };
    }
    const normalizedAssignment = `compatibility_flags = [${flags.map((flag) => JSON.stringify(flag)).join(', ')}]`;
    return {
      normalized: `${root.replace(assignment[0], normalizedAssignment)}${remainder}`,
      changed: true,
    };
  }

  const assignmentLine = `compatibility_flags = [${required.map((flag) => JSON.stringify(flag)).join(', ')}]`;
  const compatibilityDatePattern = /^([ \t]*compatibility_date[ \t]*=.*)$/m;
  if (compatibilityDatePattern.test(root)) {
    return {
      normalized: `${root.replace(
        compatibilityDatePattern,
        `$1\n${assignmentLine}`,
      )}${remainder}`,
      changed: true,
    };
  }

  const normalizedRoot = root.replace(/\s*$/, '');
  const separator = remainder.length > 0 ? '\n\n' : '\n';
  return {
    normalized: `${normalizedRoot}\n${assignmentLine}${separator}${remainder}`,
    changed: true,
  };
}

function ensureWranglerVars(
  wranglerToml: string,
  vars: Record<string, string | undefined>,
): { normalized: string; changed: boolean } {
  const entries = Object.entries(vars).filter((entry): entry is [string, string] => entry[1] !== undefined);
  if (entries.length === 0) return { normalized: wranglerToml, changed: false };

  const lines = wranglerToml.split(/\r?\n/);
  const rootVarsIndex = lines.findIndex((line) => stripTomlComment(line).trim() === '[vars]');
  let changed = false;

  if (rootVarsIndex === -1) {
    const assignments = entries.map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n');
    const normalized = wranglerToml.replace(/\s*$/, '');
    return {
      normalized: `${normalized}\n\n[vars]\n${assignments}\n`,
      changed: true,
    };
  }

  for (const [key, value] of entries) {
    const assignment = `${key} = ${JSON.stringify(value)}`;
    let blockEnd = lines.length;
    for (let index = rootVarsIndex + 1; index < lines.length; index += 1) {
      if (/^\s*\[/.test(stripTomlComment(lines[index]!))) {
        blockEnd = index;
        break;
      }
    }

    const keyPattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
    let existingIndex = -1;
    for (let index = rootVarsIndex + 1; index < blockEnd; index += 1) {
      if (keyPattern.test(stripTomlComment(lines[index]!))) {
        existingIndex = index;
        break;
      }
    }

    if (existingIndex !== -1) {
      if (lines[existingIndex]!.trim() !== assignment) {
        lines[existingIndex] = assignment;
        changed = true;
      }
    } else {
      lines.splice(rootVarsIndex + 1, 0, assignment);
      changed = true;
    }
  }

  return { normalized: changed ? lines.join('\n') : wranglerToml, changed };
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#') return line.slice(0, index);
  }
  return line;
}

function findTomlEquals(value: string, start = 0): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '=') return index;
    if (character === '}') return -1;
  }
  return -1;
}

function parseTomlKeyPath(value: string): string[] | null {
  const path: string[] = [];
  let index = 0;
  const skipWhitespace = () => {
    while (index < value.length && /\s/.test(value[index])) index += 1;
  };

  while (index < value.length) {
    skipWhitespace();
    if (index >= value.length) break;
    const start = index;
    let key: string;
    if (value[index] === '"' || value[index] === "'") {
      const quote = value[index];
      index += 1;
      let escaped = false;
      while (index < value.length) {
        const character = value[index];
        index += 1;
        if (quote === '"' && escaped) {
          escaped = false;
          continue;
        }
        if (quote === '"' && character === '\\') {
          escaped = true;
          continue;
        }
        if (character === quote) break;
      }
      if (value[index - 1] !== quote) return null;
      const raw = value.slice(start, index);
      try {
        key = quote === '"' ? JSON.parse(raw) as string : raw.slice(1, -1);
      } catch {
        return null;
      }
    } else {
      const match = value.slice(index).match(/^[A-Za-z0-9_-]+/);
      if (!match) return null;
      key = match[0];
      index += key.length;
    }
    path.push(key);
    skipWhitespace();
    if (index >= value.length) break;
    if (value[index] !== '.') return null;
    index += 1;
  }

  return path.length > 0 ? path : null;
}

function skipTomlValue(value: string, start: number): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let arrayDepth = 0;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '[') arrayDepth += 1;
    else if (character === ']') arrayDepth = Math.max(0, arrayDepth - 1);
    else if (arrayDepth === 0 && (character === ',' || character === '}')) return index;
  }
  return value.length;
}

function scanInlineTomlTable(
  value: string,
  start: number,
  parentPath: string[],
  onPath: (path: string[]) => void,
): number {
  let index = start + 1;
  while (index < value.length) {
    while (index < value.length && (value[index] === ',' || /\s/.test(value[index]))) index += 1;
    if (value[index] === '}') return index + 1;

    const equals = findTomlEquals(value, index);
    if (equals === -1) return value.length;
    const keyPath = parseTomlKeyPath(value.slice(index, equals));
    if (!keyPath) return value.length;
    const fullPath = [...parentPath, ...keyPath];
    onPath(fullPath);

    index = equals + 1;
    while (index < value.length && /\s/.test(value[index])) index += 1;
    if (value[index] === '{') {
      index = scanInlineTomlTable(value, index, fullPath, onPath);
    } else {
      index = skipTomlValue(value, index);
    }
    if (value[index] === '}') return index + 1;
  }
  return index;
}

export function assertNoProtectedWranglerRuntimeSelectors(wranglerToml: string): void {
  const protectedNames = new Set<string>(RESERVED_HOSTED_WORKER_SECRET_NAMES);
  // This one is a CLI-owned public var and is normalized below instead of
  // rejected. It is still forbidden as a Worker secret by deploy preflight.
  protectedNames.delete('FLAREBASE_RUNTIME_MODE');
  const found = new Set<string>();
  let sectionPath: string[] = [];
  const collectPath = (path: string[]) => {
    const name = path.at(-1);
    if (!name) return;
    const scopes = path.slice(0, -1).map((segment) => segment.toLowerCase());
    if (scopes.includes('vars') && protectedNames.has(name)) found.add(name);
    if (
      scopes.includes('define')
      && (RESERVED_COMPILE_TIME_BUILD_SELECTORS as readonly string[]).includes(name)
    ) found.add(name);
  };

  for (const rawLine of wranglerToml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const section = line.startsWith('[')
      && line.endsWith(']')
      && !line.startsWith('[[')
      && !line.endsWith(']]')
      ? line.slice(1, -1)
      : null;
    if (section !== null && !section.includes('[') && !section.includes(']')) {
      sectionPath = parseTomlKeyPath(section) ?? [];
      continue;
    }

    const equals = findTomlEquals(line);
    if (equals === -1) continue;
    const keyPath = parseTomlKeyPath(line.slice(0, equals));
    if (!keyPath) continue;
    const fullPath = [...sectionPath, ...keyPath];
    collectPath(fullPath);

    let valueStart = equals + 1;
    while (valueStart < line.length && /\s/.test(line[valueStart])) valueStart += 1;
    if (line[valueStart] === '{') {
      scanInlineTomlTable(line, valueStart, fullPath, collectPath);
    }
  }
  if (found.size === 0) return;

  throw new Error(
    `wrangler.toml must not define protected hosted runtime selector(s): ${[...found].join(', ')}. `
    + 'Remove them from [vars], environment vars, and [define]; configure production behavior in flarebase.config.ts. '
    + 'FLAREBASE_TEST_BUILD is reserved for the dedicated test-only Wrangler config; '
    + 'FLAREBASE_LOCAL_DEV_BUILD is injected only by the FlareBase CLI dev command.',
  );
}

function transformTomlSections(
  content: string,
  headerMatcher: (headerTrimmed: string) => boolean,
  transformSection: (sectionText: string) => string,
): string {
  const lines = content.split(/(?<=\n)/);
  const output: string[] = [];
  let inTargetSection = false;
  let buffer: string[] = [];

  const flush = () => {
    if (!inTargetSection) return;
    output.push(transformSection(buffer.join('')));
    buffer = [];
    inTargetSection = false;
  };

  for (const line of lines) {
    const trimmedHeader = stripTomlComment(line).trim();
    if (/^\[\[?[^[\]]+\]\]?$/.test(trimmedHeader)) {
      flush();
      if (headerMatcher(trimmedHeader)) {
        inTargetSection = true;
        buffer.push(line);
        continue;
      }
    }
    if (inTargetSection) {
      buffer.push(line);
    } else {
      output.push(line);
    }
  }
  flush();
  return output.join('');
}

function readAssetsDirectory(block: string): string | null {
  for (const line of block.split(/\r?\n/)) {
    const stripped = stripTomlComment(line).trim();
    const match = stripped.match(/^directory\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')$/);
    if (match) return match[1] ?? match[2] ?? null;
  }
  return null;
}

function normalizeAssetsDirectory(directory: string | null): string | null {
  if (!directory) return null;
  return directory
    .replace(/\\\\/g, '/')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
}

function hasAssetsBlock(wranglerToml: string): boolean {
  return wranglerToml.split(/\r?\n/).some((line) => stripTomlComment(line).trim() === '[assets]');
}

export function normalizeLegacyFlareBaseAssetsDirectory(
  wranglerToml: string,
): { normalized: string; changed: boolean } {
  let changed = false;

  const normalized = transformTomlSections(
    wranglerToml,
    (header) => header === '[assets]',
    (block) => {
      const normalizedDirectory = normalizeAssetsDirectory(readAssetsDirectory(block));
      const hasAssetsBinding = block.split(/\r?\n/).some((line) =>
        /^binding\s*=\s*(?:"ASSETS"|'ASSETS')$/.test(stripTomlComment(line).trim()),
      );
      const isFlareBaseAssetsBlock =
        hasAssetsBinding ||
        normalizedDirectory === FLAREBASE_ASSETS_DIRECTORY ||
        normalizedDirectory === LEGACY_FLAREBASE_ASSETS_DIRECTORY;

      if (!isFlareBaseAssetsBlock || normalizedDirectory !== LEGACY_FLAREBASE_ASSETS_DIRECTORY) {
        return block;
      }

      changed = true;
      return block
        .split(/(?<=\n)/)
        .map((line) => {
          const stripped = stripTomlComment(line).trim();
          if (!/^directory\s*=\s*(?:"[^"\n]*"|'[^'\n]*')$/.test(stripped)) return line;
          const indent = line.match(/^\s*/)?.[0] ?? '';
          const eol = line.endsWith('\n') ? '\n' : '';
          return `${indent}directory = "${FLAREBASE_ASSETS_DIRECTORY}"${eol}`;
        })
        .join('');
    },
  );

  return { normalized, changed };
}

function isFlareBaseAssetsBlock(block: string): boolean {
  const normalizedDirectory = normalizeAssetsDirectory(readAssetsDirectory(block));
  const hasAssetsBinding = block.split(/\r?\n/).some((line) =>
    /^binding\s*=\s*(?:"ASSETS"|'ASSETS')$/.test(stripTomlComment(line).trim()),
  );
  return (
    hasAssetsBinding
    || normalizedDirectory === FLAREBASE_ASSETS_DIRECTORY
    || normalizedDirectory === LEGACY_FLAREBASE_ASSETS_DIRECTORY
  );
}

function normalizeAssetsRunWorkerFirst(
  wranglerToml: string,
): { normalized: string; changed: boolean } {
  const {
    normalized: normalizedLegacyAssets,
    changed: normalizedLegacyAssetsDirectory,
  } = normalizeLegacyFlareBaseAssetsDirectory(wranglerToml);
  let changed = normalizedLegacyAssetsDirectory;

  const normalized = transformTomlSections(
    normalizedLegacyAssets,
    (header) => header === '[assets]',
    (block) => {
      if (!isFlareBaseAssetsBlock(block)) return block;
      const lines = block.split(/\r?\n/);
      let hasRunWorkerFirstTrue = false;
      let runWorkerFirstIndex = -1;
      for (let i = 0; i < lines.length; i++) {
        const stripped = stripTomlComment(lines[i]!).trim();
        if (stripped === 'run_worker_first = true') {
          hasRunWorkerFirstTrue = true;
          break;
        }
        if (/^run_worker_first\s*=\s*(true|false)$/.test(stripped)) {
          runWorkerFirstIndex = i;
        }
      }
      if (hasRunWorkerFirstTrue) return block;

      changed = true;
      if (runWorkerFirstIndex >= 0) {
        const indent = lines[runWorkerFirstIndex]!.match(/^\s*/)?.[0] ?? '';
        lines[runWorkerFirstIndex] = `${indent}run_worker_first = true`;
        return lines.join('\n');
      }

      const trimmed = block.replace(/\s*$/, '');
      return `${trimmed}\nrun_worker_first = true${block.endsWith('\n') ? '\n' : ''}`;
    },
  );

  return { normalized, changed };
}

function ensureManagedAssetsBlock(
  wranglerToml: string,
  includeManagedAssets = true,
): { normalized: string; changed: boolean } {
  if (!includeManagedAssets) {
    let changed = false;
    const stripped = transformTomlSections(
      wranglerToml,
      (header) => header === '[assets]',
      (block) => {
        if (!isFlareBaseAssetsBlock(block)) return block;
        changed = true;
        return '';
      },
    );
    return { normalized: stripped, changed };
  }

  const { normalized, changed } = normalizeAssetsRunWorkerFirst(wranglerToml);

  if (hasAssetsBlock(normalized)) {
    return { normalized, changed };
  }

  const trimmed = normalized.replace(/\s*$/, '');
  return {
    normalized: `${trimmed}\n\n[assets]\ndirectory = "${FLAREBASE_ASSETS_DIRECTORY}"\nbinding = "${FLAREBASE_ASSETS_BINDING}"\nrun_worker_first = true\n`,
    changed: true,
  };
}

function maskTomlComments(value: string): string {
  const characters = value.split('');
  let quote = '';
  let escaped = false;
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];
    if (quote) {
      if (quote === '"' && character === '\\' && !escaped) {
        escaped = true;
        continue;
      }
      if (character === quote && !escaped) quote = '';
      escaped = false;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character !== '#') continue;
    while (index < characters.length && characters[index] !== '\n') {
      characters[index] = ' ';
      index += 1;
    }
  }
  return characters.join('');
}

function quotedAssignment(value: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`).exec(value);
  return match?.[1] ?? null;
}

function rootTableRange(maskedToml: string, tableName: string): {
  headerStart: number;
  bodyStart: number;
  bodyEnd: number;
} | null {
  const header = new RegExp(`^[ \\t]*\\[${tableName}\\][^\\n]*(?:\\n|$)`, 'm').exec(maskedToml);
  if (!header || header.index === undefined) return null;
  const bodyStart = header.index + header[0].length;
  const nextHeader = /^[ \t]*\[(?:\[)?[^\n]+\]\]?[ \t]*(?:#.*)?$/m.exec(
    maskedToml.slice(bodyStart),
  );
  return {
    headerStart: header.index,
    bodyStart,
    bodyEnd: nextHeader?.index === undefined ? maskedToml.length : bodyStart + nextHeader.index,
  };
}

function arrayTableBlocks(maskedToml: string, tableName: string): string[] {
  const blocks: string[] = [];
  const headerPattern = new RegExp(`^[ \\t]*\\[\\[${tableName}\\]\\][^\\n]*(?:\\n|$)`, 'gm');
  for (const header of maskedToml.matchAll(headerPattern)) {
    if (header.index === undefined) continue;
    const bodyStart = header.index + header[0].length;
    const nextHeader = /^[ \t]*\[(?:\[)?[^\n]+\]\]?[ \t]*(?:#.*)?$/m.exec(
      maskedToml.slice(bodyStart),
    );
    const bodyEnd = nextHeader?.index === undefined
      ? maskedToml.length
      : bodyStart + nextHeader.index;
    blocks.push(maskedToml.slice(bodyStart, bodyEnd));
  }
  return blocks;
}

export const AUTH_MIGRATION_TAG = 'flarebase-auth-v1';
export const DATABASE_LIVE_MIGRATION_TAG = 'flarebase-database-live-v1';
export const ROOMS_MIGRATION_TAG = 'flarebase-rooms-v1';
export const LOGS_MIGRATION_TAG = 'flarebase-logs-v1';
export const TABLE_STORAGE_MIGRATION_TAG = 'flarebase-table-storage-v1';
export const ACTORS_MIGRATION_TAG = 'flarebase-actors-v1';

export type ManagedDoKey = 'auth' | 'databaseLive' | 'rooms' | 'logs' | 'tableStorage' | 'actors';

export interface ManagedDoSpec {
  readonly key: ManagedDoKey;
  readonly tag: string;
  readonly binding: string;
  readonly className: string;
  /**
   * When true, any existing Wrangler binding/migration referencing this binding
   * or class name is rejected as a framework-owned conflict. When false
   * (legacy-scaffolded built-in DOs), an exact `{ name, class_name }` binding
   * already declared in wrangler.toml is respected and skipped.
   */
  readonly strictFrameworkOwned: boolean;
}

export const MANAGED_DO_SPECS: readonly ManagedDoSpec[] = [
  {
    key: 'auth',
    tag: AUTH_MIGRATION_TAG,
    binding: 'AUTH',
    className: 'AuthDO',
    strictFrameworkOwned: false,
  },
  {
    key: 'databaseLive',
    tag: DATABASE_LIVE_MIGRATION_TAG,
    binding: 'DATABASE_LIVE',
    className: 'DatabaseLiveDO',
    strictFrameworkOwned: false,
  },
  {
    key: 'rooms',
    tag: ROOMS_MIGRATION_TAG,
    binding: 'ROOMS',
    className: 'RoomsDO',
    strictFrameworkOwned: false,
  },
  {
    key: 'logs',
    tag: LOGS_MIGRATION_TAG,
    binding: 'LOGS',
    className: 'LogsDO',
    strictFrameworkOwned: false,
  },
  {
    key: 'tableStorage',
    tag: TABLE_STORAGE_MIGRATION_TAG,
    binding: 'TABLE_STORAGE',
    className: 'TableStorageDO',
    strictFrameworkOwned: true,
  },
  {
    key: 'actors',
    tag: ACTORS_MIGRATION_TAG,
    binding: 'ACTORS',
    className: 'ActorDO',
    strictFrameworkOwned: true,
  },
] as const;

export const MANAGED_DO_MIGRATION_TAGS: ReadonlySet<string> = new Set(
  MANAGED_DO_SPECS.map((spec) => spec.tag),
);

export interface ManagedDoWranglerSelection {
  auth?: boolean;
  databaseLive?: boolean;
  rooms?: boolean;
  logs?: boolean;
  tableStorage?: boolean;
  actors?: boolean;
}

function hasConfiguredOAuthProviders(auth: FlareBaseConfig['auth']): boolean {
  if (!auth || typeof auth !== 'object') return false;
  if (Array.isArray(auth.allowedOAuthProviders) && auth.allowedOAuthProviders.length > 0) {
    return true;
  }
  const oauth = auth.oauth;
  if (!oauth || typeof oauth !== 'object') return false;
  for (const [key, value] of Object.entries(oauth)) {
    if (key === 'oidc') {
      if (value && typeof value === 'object' && Object.keys(value).length > 0) return true;
    } else if (value !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * Determine which framework-managed SQLite Durable Objects are required by a
 * materialized `FlareBaseConfig`.
 */
export function resolveManagedDoSelection(config: FlareBaseConfig): ManagedDoWranglerSelection {
  const hasDoTables = Object.values(resolveDatabaseTables(config)).some(
    (table) => table.storage === 'do',
  );
  return {
    auth: hasConfiguredOAuthProviders(config.auth),
    databaseLive: config.databaseLive !== undefined && config.databaseLive.enabled !== false,
    rooms: Boolean(config.room && typeof config.room === 'object'),
    logs: config.analytics?.logs === 'do',
    tableStorage: hasDoTables,
    actors: Object.keys(config.actors ?? {}).length > 0,
  };
}

export function hasAnyManagedDoSelection(selection: ManagedDoWranglerSelection): boolean {
  return MANAGED_DO_SPECS.some((spec) => Boolean(selection[spec.key]));
}

/**
 * Augment the staged Wrangler file with framework-managed SQLite Durable Objects
 * required by `selection`, keeping user migration blocks, legacy built-in DO
 * declarations, and any previously published migration prefix ordering intact.
 */
export function configureManagedDoWrangler(
  path: string,
  selection: ManagedDoWranglerSelection,
  priorTags: readonly string[] = [],
): string[] {
  const requestedSpecs = MANAGED_DO_SPECS.filter(
    (spec) => Boolean(selection[spec.key]) || priorTags.includes(spec.tag),
  );
  if (requestedSpecs.length === 0) {
    return [...priorTags];
  }

  const { rawConfig, redirected } = readLocalWranglerConfig(path);
  const original = readFileSync(path, 'utf8');
  if (redirected || Object.hasOwn(rawConfig, 'exports')
    || Object.values(rawConfig.env ?? {}).some(env => env && typeof env === 'object' && ('durable_objects' in env || 'migrations' in env))) {
    throw new Error('Managed Durable Objects require top-level Wrangler bindings and [[migrations]], without redirects or declarative exports.');
  }
  const masked = maskTomlComments(original);
  const bindings = rawConfig.durable_objects?.bindings ?? [];
  if (!Array.isArray(bindings)) {
    throw new Error('Managed Durable Objects require a top-level [durable_objects] bindings array.');
  }

  const activeSpecs = requestedSpecs.filter((spec) => {
    if (spec.strictFrameworkOwned || priorTags.includes(spec.tag)) {
      return true;
    }
    const alreadyDeclared = bindings.some(
      (binding) => binding.name === spec.binding && binding.class_name === spec.className,
    );
    return !alreadyDeclared;
  });
  if (activeSpecs.length === 0) {
    return [...priorTags];
  }

  for (const spec of activeSpecs) {
    if (bindings.some(binding => binding.name === spec.binding || binding.class_name === spec.className)) {
      throw new Error(`${spec.binding} and ${spec.className} are framework-owned; remove the conflicting Wrangler binding.`);
    }
    for (const table of ['kv_namespaces', 'r2_buckets', 'd1_databases', 'vectorize', 'hyperdrive', 'services']) {
      if (arrayTableBlocks(masked, table).some(block => quotedAssignment(block, 'binding') === spec.binding)) {
        throw new Error(`${spec.binding} is a reserved framework binding.`);
      }
    }
    if (Object.hasOwn(rawConfig.vars ?? {}, spec.binding)) {
      throw new Error(`${spec.binding} is a reserved framework binding.`);
    }
  }

  const headers = [...masked.matchAll(/^[ \t]*\[\[migrations\]\][ \t]*(?:\r?\n|$)/gm)];
  const configured = rawConfig.migrations ?? [];
  if (!Array.isArray(configured) || headers.length !== configured.length) {
    throw new Error('Managed Durable Objects require migrations in top-level [[migrations]] blocks.');
  }
  const blocks = new Map<string, string>();
  const blockRanges: { start: number; end: number }[] = [];
  for (const [index, header] of headers.entries()) {
    const start = header.index;
    const bodyStart = start + header[0].length;
    const next = /^[ \t]*\[\[?[^\n\]]+\]\]?[ \t]*(?:\r?$)/m.exec(masked.slice(bodyStart));
    const end = next ? bodyStart + next.index : original.length;
    const tag = configured[index]?.tag;
    const body = masked.slice(bodyStart, end);
    const conflictsManagedSpec = activeSpecs.some(
      (spec) => tag === spec.tag || new RegExp(`["']${spec.className}["']`).test(body),
    );
    if (!tag || blocks.has(tag) || conflictsManagedSpec || quotedAssignment(body, 'tag') !== tag) {
      throw new Error('Managed Durable Objects require unique migration tags and unused framework-owned migration tags and classes.');
    }
    blockRanges.push({ start, end });
    blocks.set(tag, original.slice(start, end).trimEnd());
  }

  const configuredTags = [...blocks.keys()];
  const recordedUserTags = priorTags.filter((tag) => !MANAGED_DO_MIGRATION_TAGS.has(tag));
  if (!recordedUserTags.every((tag, index) => configuredTags[index] === tag)) {
    throw new Error('Published Wrangler migration tags must remain an unchanged prefix: restore their original order.');
  }

  for (const spec of activeSpecs) {
    blocks.set(spec.tag, [
      '[[migrations]]',
      `tag = "${spec.tag}"`,
      `new_sqlite_classes = ["${spec.className}"]`,
    ].join('\n'));
  }

  const nextTags: string[] = priorTags.length
    ? [...priorTags, ...configuredTags.slice(recordedUserTags.length)]
    : [...configuredTags];
  for (const spec of activeSpecs) {
    if (!nextTags.includes(spec.tag)) {
      nextTags.push(spec.tag);
    }
  }

  let normalized = original;
  for (const { start, end } of blockRanges.reverse()) {
    normalized = normalized.slice(0, start) + normalized.slice(end);
  }

  const entries = activeSpecs.map(
    (spec) => `{ name = "${spec.binding}", class_name = "${spec.className}" }`,
  );
  const root = rootTableRange(maskTomlComments(normalized), 'durable_objects');
  if (!root) {
    if (bindings.length) throw new Error('Managed Durable Objects require a top-level [durable_objects] bindings array.');
    normalized += `\n[durable_objects]\nbindings = [\n${entries.map((entry) => `  ${entry},`).join('\n')}\n]\n`;
  } else {
    const body = maskTomlComments(normalized.slice(root.bodyStart, root.bodyEnd));
    const match = /\bbindings\s*=\s*\[([\s\S]*?)\]/m.exec(body);
    if (!match) throw new Error('Managed Durable Objects require a top-level [durable_objects] bindings array.');
    const start = root.bodyStart + match.index + match[0].indexOf('[') + 1;
    const end = root.bodyStart + match.index + match[0].length - 1;
    const middle = body.slice(match.index + match[0].indexOf('[') + 1, match.index + match[0].length - 1).trimEnd();
    const separator = middle && !middle.endsWith(',') ? ',' : '';
    const insertion = start + middle.length;
    const injectedLines = entries.map((entry) => `  ${entry},`).join('\n');
    normalized = normalized.slice(0, insertion) + separator + normalized.slice(insertion, end)
      + `\n${injectedLines}\n` + normalized.slice(end);
  }

  writeFileSync(path, `${normalized.trimEnd()}\n\n${nextTags.map(tag => blocks.get(tag)).join('\n\n')}\n`);
  return nextTags;
}

/** Augment the staged Wrangler file only. Keep user migration blocks and their ordering intact. */
export function configureTableStorageWrangler(path: string, priorTags: readonly string[] = []): string[] {
  return configureManagedDoWrangler(path, { tableStorage: true }, priorTags);
}

export function generateTempWranglerToml(
  wranglerPath: string,
  options: GenerateTempWranglerTomlOptions,
): string | null {
  const supported = new Set<string>(['kv_namespace', 'd1_database', 'vectorize']);
  if (options.bindings.some(binding => !supported.has(binding.type))) {
    throw new Error('Invalid or retired Wrangler resource binding type.');
  }
  const bindings = options.bindings.filter((binding, index, all) =>
    all.findIndex((candidate) =>
      candidate.type === binding.type && candidate.binding === binding.binding) === index,
  );
  const rateLimitBindings = options.rateLimitBindings ?? [];
  const sendEmailBinding = options.sendEmailBinding;
  if (sendEmailBinding !== undefined && !isSafeWorkerBindingName(sendEmailBinding)) {
    throw new Error(
      `Cloudflare email binding '${String(sendEmailBinding)}' is invalid. `
      + 'Use a JavaScript identifier such as EMAIL or TRANSACTIONAL_EMAIL.',
    );
  }
  const replaceTriggers = options.triggerMode === 'replace';
  const managedCrons = replaceTriggers ? options.managedCrons : [];

  const original = readFileSync(wranglerPath, 'utf-8');
  assertNoProtectedWranglerRuntimeSelectors(original);
  for (const spec of MANAGED_DO_SPECS) {
    if (original.includes(spec.tag)
      && (bindings.some(binding => binding.binding === spec.binding)
        || rateLimitBindings.some(binding => binding.binding === spec.binding)
        || sendEmailBinding === spec.binding)) {
      throw new Error(`${spec.binding} is a reserved framework binding.`);
    }
  }
  if (options.requirePrimaryD1) {
    const d1 = bindings.filter((binding) => binding.type === 'd1_database');
    if (d1.length !== 1 || d1[0].binding !== 'DB' || d1[0].id !== 'local') {
      throw new Error('The local runtime requires exactly one CLI-managed DB binding.');
    }
    // Validate with Wrangler, then require the placeholder to be in the
    // canonical form the section rewriter below can replace.
    const { rawConfig, redirected } = readLocalWranglerConfig(wranglerPath);
    const configured = rawConfig.d1_databases ?? [];
    const rewriterBindings = parseWranglerResourceConfig(original);
    const envHasDatabase = Object.values(rawConfig.env ?? {}).some(env =>
      env && typeof env === 'object' && (Object.hasOwn(env, 'd1_databases') || Object.hasOwn(env, 'hyperdrive')));
    if (redirected || rawConfig.hyperdrive !== undefined || envHasDatabase
      || !Array.isArray(configured) || configured.length > 1
      || (rawConfig.d1_databases !== undefined && configured.length !== 1)
      || configured.length !== rewriterBindings.d1Databases.length
      || configured.some(db => !db || db.binding !== 'DB' || !db.database_name || db.database_id !== 'local'
        || Object.keys(db).some(key => !['binding', 'database_name', 'database_id'].includes(key)))) {
      throw new Error('The local single-D1 runtime cannot reuse legacy or preconfigured database bindings.');
    }
  }
  const { normalized: runtimeNormalized, changed: normalizedRuntimeMode } =
    ensureWranglerVars(original, {
      ...options.extraVars,
      ...(options.runtimeMode ? { FLAREBASE_RUNTIME_MODE: options.runtimeMode } : {}),
    });
  const { normalized: compatibilityNormalized, changed: normalizedCompatibilityFlags } =
    ensureRequiredCompatibilityFlags(
      runtimeNormalized,
      options.requiredCompatibilityFlags,
    );
  const { normalized: normalizedOriginal, changed: normalizedAssetsRouting } =
    ensureManagedAssetsBlock(compatibilityNormalized, options.includeManagedAssets ?? true);
  const workerName = extractWranglerWorkerName(original) || 'flarebase';
  if (
    bindings.length === 0 &&
    !replaceTriggers &&
    rateLimitBindings.length === 0 &&
    !sendEmailBinding &&
    !normalizedRuntimeMode &&
    !normalizedCompatibilityFlags &&
    !normalizedAssetsRouting
  ) {
    return null;
  }

  const kvBindingNames = new Set(
    bindings.filter((binding) => binding.type === 'kv_namespace').map((binding) => binding.binding),
  );
  const d1BindingNames = new Set(
    bindings.filter((binding) => binding.type === 'd1_database').map((binding) => binding.binding),
  );
  const rateLimitBindingNames = new Set(rateLimitBindings.map((binding) => binding.binding));
  let hasRequiredSendEmailBinding = false;
  if (sendEmailBinding) {
    transformTomlSections(
      normalizedOriginal,
      (header) => header === '[[send_email]]',
      (block) => {
        for (const line of block.split(/\r?\n/)) {
          const stripped = stripTomlComment(line).trim();
          const match = stripped.match(/^name\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')$/);
          if ((match?.[1] ?? match?.[2]) === sendEmailBinding) {
            hasRequiredSendEmailBinding = true;
          }
        }
        return block;
      },
    );
  }
  const readSectionQuotedValue = (block: string, key: 'name' | 'binding'): string | null => {
    for (const line of block.split(/\r?\n/)) {
      const stripped = stripTomlComment(line).trim();
      const match = stripped.match(new RegExp(`^${key}\\s*=\\s*(?:"([^"\\n]+)"|'([^'\\n]+)')$`));
      if (match) return match[1] ?? match[2] ?? null;
    }
    return null;
  };
  let sanitizedOriginal =
    rateLimitBindingNames.size > 0
      ? transformTomlSections(
          normalizedOriginal,
          (header) => header === '[[unsafe.bindings]]',
          (block) => {
            const name = readSectionQuotedValue(block, 'name');
            return name && rateLimitBindingNames.has(name) ? '' : block;
          },
        )
      : normalizedOriginal;
  if (kvBindingNames.size > 0) {
    sanitizedOriginal = transformTomlSections(
      sanitizedOriginal,
      (header) => header === '[[kv_namespaces]]',
      (block) => {
        const binding = readSectionQuotedValue(block, 'binding');
        return binding && kvBindingNames.has(binding) ? '' : block;
      },
    );
  }
  if (replaceTriggers) {
    sanitizedOriginal = transformTomlSections(
      sanitizedOriginal,
      (header) => header === '[triggers]',
      () => '',
    );
  }
  if (d1BindingNames.size > 0) {
    sanitizedOriginal = transformTomlSections(
      sanitizedOriginal,
      (header) => header === '[[d1_databases]]',
      (block) => {
        const binding = readSectionQuotedValue(block, 'binding');
        return binding && d1BindingNames.has(binding) ? '' : block;
      },
    );
  }
  const sections: string[] = [sanitizedOriginal];
  let didAppend = false;
  function appendManagedSection(section: string): void {
    if (!didAppend) {
      sections.push('', '# ─── Auto-provisioned bindings ───');
      didAppend = true;
    }
    sections.push('', section);
  }

  const kvBindings = bindings.filter((b) => b.type === 'kv_namespace');
  const d1Bindings = bindings.filter((b) => b.type === 'd1_database');
  const vecBindings = bindings.filter((b) => b.type === 'vectorize');

  if (kvBindings.length > 0) {
    for (const b of kvBindings) {
      appendManagedSection(`[[kv_namespaces]]\nbinding = ${JSON.stringify(b.binding)}\nid = ${JSON.stringify(b.id)}`);
    }
  }

  if (d1Bindings.length > 0) {
    for (const b of d1Bindings) {
      appendManagedSection(
        `[[d1_databases]]\nbinding = ${JSON.stringify(b.binding)}\ndatabase_name = ${JSON.stringify(b.resourceName ?? buildManagedD1DatabaseName(workerName, b.name))}\ndatabase_id = ${JSON.stringify(b.id)}`,
      );
    }
  }

  for (const b of vecBindings) {
    appendManagedSection(`[[vectorize]]\nbinding = ${JSON.stringify(b.binding)}\nindex_name = ${JSON.stringify(b.id)}`);
  }

  if (rateLimitBindings.length > 0) {
    for (const binding of rateLimitBindings) {
      appendManagedSection(
        `[[unsafe.bindings]]\nname = ${JSON.stringify(binding.binding)}\ntype = "ratelimit"\nnamespace_id = ${JSON.stringify(binding.namespaceId)}\nsimple = { limit = ${binding.limit}, period = ${binding.period} }`,
      );
    }
  }

  if (sendEmailBinding && !hasRequiredSendEmailBinding) {
    appendManagedSection(`[[send_email]]\nname = ${JSON.stringify(sendEmailBinding)}`);
  }

  if (replaceTriggers) {
    const crons = [...new Set(managedCrons.map(normalizeCronExpression))].sort();
    appendManagedSection(`[triggers]\ncrons = [${crons.map((cron) => JSON.stringify(cron)).join(', ')}]`);
  }

  if (
    !didAppend
    && !normalizedAssetsRouting
    && !normalizedRuntimeMode
    && !normalizedCompatibilityFlags

    && (!sendEmailBinding || hasRequiredSendEmailBinding)
  ) return null;

  const tempDir = dirname(wranglerPath);
  const tempPath = join(tempDir, `.wrangler.generated.${randomBytes(6).toString('hex')}.toml`);
  writeFileSync(tempPath, sections.join('\n') + '\n', 'utf-8');
  return tempPath;
}
