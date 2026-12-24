import { readFileSync, writeFileSync } from 'node:fs';
import { resolveDatabaseTables, type FlareBaseConfig } from '@flarebase/shared';
import { readLocalWranglerConfig } from './wrangler.js';
import { arrayTableBlocks, maskTomlComments, quotedAssignment, rootTableRange } from './wrangler-toml-utils.js';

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
