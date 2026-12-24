import { normalizeCronExpression } from './cron.js';
import {
  FORBIDDEN_OBJECT_KEYS,
  STRIPPED_FUNCTION_MARKER,
  assertSingleD1ProjectConfig,
  resolveDatabaseTables,
  type AnalyticsLogsMode,
  type CloudflareConfig,
  type FlareBaseConfig,
  type ServiceKeyEntry,
  type ServiceKeysConfig,
  type StorageBucketConfig,
  type TableConfig,
} from './config-types.js';
import { validateAdminConfig, validateAdminSafeUrl } from './admin-config.js';
import {
  CURRENT_PLUGIN_API_VERSION,
  type FunctionDefinition,
  type PluginInstance,
} from './functions-config.js';
import {
  normalizeRoomConfig,
  validateRoomConfig,
  type RoomConfig,
} from './room-config.js';

const FRONTEND_FORBIDDEN_HEADERS = new Set(['content-length', 'set-cookie', 'transfer-encoding']);
const HOMEPAGE_FORBIDDEN_HEADERS = new Set(['content-length', 'transfer-encoding']);

function validateCustomHeaders(
  headers: unknown,
  fieldPath: string,
  forbiddenHeaders: ReadonlySet<string>,
): void {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error(`${fieldPath} must be an object of string values.`);
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!name.trim() || typeof value !== 'string') {
      throw new Error(`${fieldPath} must contain non-empty names and string values.`);
    }
    if (forbiddenHeaders.has(name.toLowerCase())) {
      throw new Error(`${fieldPath} cannot override ${name}.`);
    }
    try {
      new Headers([[name, value]]);
    } catch {
      throw new Error(`${fieldPath} contains an invalid header: ${name}.`);
    }
  }
}

function isValidAuthCookieBaseName(name: unknown): name is string {
  return (
    typeof name === 'string'
    && name.length > 0
    && name.length <= 64
    && /^[A-Za-z0-9._-]+$/.test(name)
    && !name.startsWith('__Secure-')
    && !name.startsWith('__Host-')
    && name !== 'flarebase-admin-refresh'
  );
}

export function normalizeFrontendMountPath(mountPath: string | undefined): string {
  if (!mountPath) return '/';
  const trimmed = mountPath.trim();
  if (!trimmed || trimmed === '/') return '/';
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped || '/';
}

const RESERVED_FRONTEND_MOUNT_PREFIXES = ['/admin', '/api', '/internal'] as const;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateFrontendMountPath(mountPath: string): string {
  if (typeof mountPath !== 'string' || mountPath.trim().length === 0) {
    throw new Error('frontend.mountPath must be a non-empty string when provided.');
  }
  if (!mountPath.startsWith('/')) {
    throw new Error('frontend.mountPath must start with "/".');
  }
  if (mountPath !== mountPath.trim() || hasControlOrWhitespace(mountPath)) {
    throw new Error('frontend.mountPath must not contain whitespace or control characters.');
  }
  if (mountPath.includes('\\') || mountPath.includes('?') || mountPath.includes('#')) {
    throw new Error('frontend.mountPath cannot contain backslashes, query strings, or fragments.');
  }
  if (mountPath.includes('//')) {
    throw new Error('frontend.mountPath must not contain repeated slashes.');
  }
  const normalized = normalizeFrontendMountPath(mountPath);
  if (normalized === '/') {
    return '/';
  }
  const segments = normalized.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('frontend.mountPath must be a clean path without empty, ".", or ".." segments.');
  }
  for (const prefix of RESERVED_FRONTEND_MOUNT_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new Error(`frontend.mountPath cannot overlap with reserved ${prefix} routes.`);
    }
  }
  return normalized;
}

export function normalizeCaptchaHostname(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('*')) return null;
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (
      parsed.username
      || parsed.password
      || parsed.port
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
    ) return null;
    return parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
  } catch {
    return null;
  }
}

function captchaHostnameFromUrl(value: string): string | null {
  const trimmed = value.trim().replace(/\*$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      !['http:', 'https:'].includes(parsed.protocol)
      || parsed.username
      || parsed.password
    ) return null;
    const hostname = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    return hostname.includes('*') ? null : hostname;
  } catch {
    return null;
  }
}

/**
 * Resolve exact Turnstile hostnames from explicit CAPTCHA configuration and
 * the public application origins already present in FlareBase config.
 */
export function resolveCaptchaHostnames(config: FlareBaseConfig): string[] {
  const hostnames = new Set<string>();
  const addHostname = (value: unknown) => {
    if (typeof value !== 'string') return;
    const hostname = normalizeCaptchaHostname(value);
    if (hostname) hostnames.add(hostname);
  };
  const addUrl = (value: unknown) => {
    if (typeof value !== 'string') return;
    const hostname = captchaHostnameFromUrl(value);
    if (hostname) hostnames.add(hostname);
  };

  if (config.captcha && typeof config.captcha === 'object') {
    for (const hostname of config.captcha.hostnames ?? []) addHostname(hostname);
  }
  addUrl(config.baseUrl);
  const corsOrigins = Array.isArray(config.cors?.origin)
    ? config.cors.origin
    : [config.cors?.origin];
  for (const origin of corsOrigins) addUrl(origin);
  for (const redirect of config.auth?.allowedRedirectUrls ?? []) addUrl(redirect);
  const passkeyOrigins = Array.isArray(config.auth?.passkeys?.origin)
    ? config.auth.passkeys.origin
    : [config.auth?.passkeys?.origin];
  for (const origin of passkeyOrigins) addUrl(origin);

  return Array.from(hostnames).sort();
}

/**
 * Collect the plugin function identities that share the application registry.
 * A logical name is exclusive across plugins and app files, independently of
 * trigger type or HTTP method.
 */
export function resolvePluginFunctions(
  plugins?: readonly PluginInstance[],
  occupiedNames?: ReadonlySet<string>,
): Map<string, { pluginName: string; definition: FunctionDefinition }> {
  const result = new Map<string, { pluginName: string; definition: FunctionDefinition }>();
  for (const plugin of plugins ?? []) {
    for (const [name, definition] of Object.entries(plugin.functions ?? {})) {
      const segments = name.split('/');
      if (segments[0] === '__hook__' || segments.some(
        segment => FORBIDDEN_OBJECT_KEYS.has(segment)
          || !/^[A-Za-z0-9._~-]+$/.test(segment)
          || segment === '.'
          || segment === '..',
      )) {
        throw new Error(`Plugin '${plugin.name}': invalid or reserved function name '${name}'.`);
      }
      const previous = result.get(name);
      if (previous || occupiedNames?.has(name)) {
        throw new Error(
          `Duplicate function name '${name}': plugin '${plugin.name}' and `
          + (previous ? `plugin '${previous.pluginName}'.` : 'an application function.'),
        );
      }
      result.set(name, { pluginName: plugin.name, definition });
    }
  }
  return result;
}

function validatePlugins(config: FlareBaseConfig): void {
  if (config.plugins === undefined) return;
  if (!Array.isArray(config.plugins)) {
    throw new Error('plugins must be an array. Example: plugins: [stripePlugin({...})]');
  }
  const seen = new Set<string>();
  for (const plugin of config.plugins) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name) {
      throw new Error('Each plugin must have a "name" property.');
    }
    if (Object.hasOwn(plugin, 'dbBlock') || Object.hasOwn(plugin, 'provider')) {
      throw new Error(`Plugin '${plugin.name}': dbBlock and provider have been removed. Plugin tables use the primary database.`);
    }
    if (plugin.pluginApiVersion !== CURRENT_PLUGIN_API_VERSION) {
      throw new Error(
        `Plugin '${plugin.name}' targets pluginApiVersion '${String(plugin.pluginApiVersion)}', `
          + `but this FlareBase build requires '${CURRENT_PLUGIN_API_VERSION}'. `
          + 'Rebuild the plugin against the current @flarebase/plugin-core version.',
      );
    }
    if (seen.has(plugin.name)) throw new Error(`Duplicate plugin: '${plugin.name}'.`);
    seen.add(plugin.name);
  }
  for (const [name, { pluginName, definition }] of resolvePluginFunctions(config.plugins)) {
    if (definition?.trigger?.type !== 'schedule') continue;
    try {
      normalizeCronExpression(definition.trigger.cron);
    } catch (error) {
      throw new Error(
        `Plugin '${pluginName}' schedule function '${name}' has an invalid cron: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

const VALID_ANALYTICS_LOGS_MODES: readonly AnalyticsLogsMode[] = ['auto', 'do', 'console', 'off'];

function validateAnalyticsConfig(config: FlareBaseConfig): void {
  if (config.analytics === undefined) return;
  if (!config.analytics || typeof config.analytics !== 'object' || Array.isArray(config.analytics)) {
    throw new Error('analytics must be an object.');
  }
  if (
    config.analytics.logs !== undefined
    && (typeof config.analytics.logs !== 'string' || !VALID_ANALYTICS_LOGS_MODES.includes(config.analytics.logs))
  ) {
    throw new Error(
      `analytics.logs must be one of: ${VALID_ANALYTICS_LOGS_MODES.join(', ')}.`,
    );
  }
}

function validateActorsConfig(
  config: FlareBaseConfig,
  options: { allowStrippedFunctions: boolean },
): void {
  if (config.actors === undefined) return;
  if (!config.actors || typeof config.actors !== 'object' || Array.isArray(config.actors)) {
    throw new Error('actors must be an object mapping actor names to ActorDefinition objects.');
  }
  const isHandler = (value: unknown): boolean =>
    typeof value === 'function' || (options.allowStrippedFunctions && value === STRIPPED_FUNCTION_MARKER);

  for (const [name, definition] of Object.entries(config.actors)) {
    if (name.trim().length === 0 || name.length > 128 || name.includes('\0')) {
      throw new Error(`actors['${name}']: actor name must be a non-empty string up to 128 characters without null bytes.`);
    }
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new Error(`actors['${name}'] must be an ActorDefinition object.`);
    }
    if (
      definition.concurrency !== undefined
      && definition.concurrency !== 'serial'
      && definition.concurrency !== 'concurrent'
    ) {
      throw new Error(`actors['${name}'].concurrency must be 'serial' or 'concurrent'.`);
    }
    if (!isHandler(definition.onCall)) {
      throw new Error(`actors['${name}'].onCall must be a function.`);
    }
    if (definition.onAlarm !== undefined && !isHandler(definition.onAlarm)) {
      throw new Error(`actors['${name}'].onAlarm must be a function when provided.`);
    }
  }
}

export function materializeConfig(config: FlareBaseConfig): FlareBaseConfig {
  if (!config || typeof config !== 'object') {
    return {};
  }

  assertSingleD1ProjectConfig(config);
  if (config.auth && (Object.hasOwn(config.auth, 'provider') || Object.hasOwn(config.auth, 'connectionString'))) {
    throw new Error('auth.provider and auth.connectionString have been removed. Authentication uses the primary DB binding.');
  }

  if ((config as FlareBaseConfig & { [MATERIALIZED_CONFIG]?: true })[MATERIALIZED_CONFIG]) {
    return config;
  }

  validatePlugins(config);
  validateAnalyticsConfig(config);
  validateActorsConfig(config, { allowStrippedFunctions: true });
  resolveDatabaseTables(config);
  validateAdminConfig(config);

  assertNoLegacyConfigAliases(config);
  normalizeRoomConfig(config);
  normalizeServiceKeysShorthand(config);
  if (config.frontend?.mountPath !== undefined) {
    validateFrontendMountPath(config.frontend.mountPath);
  }

  return config;
}

/**
 * Normalize `secret` shorthand on service key entries to the canonical
 * `secretSource: 'inline'` + `inlineSecret` form.
 *
 * This allows users to write:
 *   { kid: 'dev', tier: 'root', scopes: ['*'], secret: 'sk-xxx' }
 * instead of:
 *   { kid: 'dev', tier: 'root', scopes: ['*'], secretSource: 'inline', inlineSecret: 'sk-xxx' }
 */
function normalizeServiceKeysShorthand(config: FlareBaseConfig): void {
  if (!config.serviceKeys?.keys?.length) return;
  for (const entry of config.serviceKeys.keys) {
    const raw = entry as ServiceKeyEntry & { secret?: string };
    if (raw.secret && !raw.secretSource) {
      raw.secretSource = 'inline';
      raw.inlineSecret = raw.secret;
      delete raw.secret;
    }
  }
}

function hasOwnKey(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function legacyConfigError(path: string, guidance: string): Error {
  return new Error(`Legacy config syntax is no longer supported at ${path}. ${guidance}`);
}

const MATERIALIZED_CONFIG = Symbol.for('flarebase.config.materialized');

function assertNoLegacyConfigAliases(config: FlareBaseConfig): void {
  const authConfig = config.auth as Record<string, unknown> | undefined;
  if (authConfig && hasOwnKey(authConfig, 'shardCount')) {
    throw legacyConfigError(
      'auth.shardCount',
      'Auth shards are fixed internally now, so remove shardCount from the config.',
    );
  }

  const functionsConfig = config.functions as Record<string, unknown> | undefined;
  if (functionsConfig && hasOwnKey(functionsConfig, 'hookTimeout')) {
    throw legacyConfigError(
      'functions.hookTimeout',
      'Blocking auth/storage hook timeouts are fixed internally. Remove hookTimeout and use functions.scheduleFunctionTimeout only for scheduled functions.',
    );
  }

  const validateTableAliases = (owner: string, tables: Record<string, TableConfig>) => {
    for (const [tableName, tableConfig] of Object.entries(tables)) {
      const path = `${owner}.${tableName}`;
      if (Object.hasOwn(tableConfig, 'rules')) {
        throw legacyConfigError(`${path}.rules`, `Use ${path}.access instead.`);
      }
      for (const [fieldName, fieldConfig] of Object.entries(tableConfig.schema ?? {})) {
        if (fieldConfig && Object.hasOwn(fieldConfig, 'ref')) {
          throw legacyConfigError(`${path}.schema.${fieldName}.ref`, 'Use references instead.');
        }
      }
      for (const [index, migration] of (tableConfig.migrations ?? []).entries()) {
        const migrationPath = `${path}.migrations[${index}]`;
        if (Object.hasOwn(migration, 'upPg')) {
          throw legacyConfigError(`${migrationPath}.upPg`, 'Use up with SQLite migration SQL.');
        }
        if (typeof migration.description !== 'string' || migration.description.trim().length === 0) {
          throw new Error(`${migrationPath}.description is required. Add a short summary such as "Add slug column".`);
        }
      }
    }
  };
  validateTableAliases('database.tables', config.database?.tables ?? {});
  for (const plugin of config.plugins ?? []) {
    validateTableAliases(`plugins.${plugin.name}.tables`, plugin.tables ?? {});
  }

  for (const [bucketName, bucketConfig] of Object.entries(config.storage?.buckets ?? {})) {
    const rawBucketConfig = bucketConfig as StorageBucketConfig & Record<string, unknown>;
    if (hasOwnKey(rawBucketConfig, 'rules')) {
      throw legacyConfigError(
        `storage.buckets.${bucketName}.rules`,
        `Use storage.buckets.${bucketName}.access instead.`,
      );
    }
    if (hasOwnKey(rawBucketConfig, 'maxFileSize')) {
      throw legacyConfigError(
        `storage.buckets.${bucketName}.maxFileSize`,
        `Validate file.size inside storage.buckets.${bucketName}.access.write instead.`,
      );
    }
    if (hasOwnKey(rawBucketConfig, 'allowedMimeTypes')) {
      throw legacyConfigError(
        `storage.buckets.${bucketName}.allowedMimeTypes`,
        `Validate file.contentType inside storage.buckets.${bucketName}.access.write instead.`,
      );
    }
  }

  if (Object.hasOwn(config, 'rooms')) {
    throw legacyConfigError('rooms', 'Configure one room type with room; use distinct room IDs for instances.');
  }
  if (config.room !== undefined) {
    if (!config.room || typeof config.room !== 'object' || Array.isArray(config.room)) {
      throw new Error('room must be a room configuration object.');
    }
    const roomConfig = config.room;
    const rawRoomConfig = roomConfig as RoomConfig & Record<string, unknown>;
    if (hasOwnKey(rawRoomConfig, 'mode')) {
      throw legacyConfigError(
        `room.mode`,
        'Room mode no longer exists. Remove the field and use handlers/access only.',
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onCreate')) {
      throw legacyConfigError(
        `room.onCreate`,
        `Move it to room.handlers.lifecycle.onCreate.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onJoin')) {
      throw legacyConfigError(
        `room.onJoin`,
        `Move it to room.handlers.lifecycle.onJoin.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onLeave')) {
      throw legacyConfigError(
        `room.onLeave`,
        `Move it to room.handlers.lifecycle.onLeave.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onDestroy')) {
      throw legacyConfigError(
        `room.onDestroy`,
        `Move it to room.handlers.lifecycle.onDestroy.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onAction')) {
      throw legacyConfigError(
        `room.onAction`,
        `Move it to room.handlers.actions.`,
      );
    }
    if (hasOwnKey(rawRoomConfig, 'onTimer')) {
      throw legacyConfigError(
        `room.onTimer`,
        `Move it to room.handlers.timers.`,
      );
    }
  }
}

// ─── Helper Functions ───

const VALID_FIELD_TYPES: readonly string[] = [
  'string',
  'text',
  'number',
  'boolean',
  'datetime',
  'json',
];

/** Auto-field names that cannot be type-overridden in user schema. */
const AUTO_FIELD_NAMES: readonly string[] = ['id', 'createdAt', 'updatedAt'];
const AUTO_FIELD_BY_LOWER = new Map(AUTO_FIELD_NAMES.map((name) => [name.toLowerCase(), name]));

/** Provider-maintained columns that must never overlap user data. */
const INTERNAL_FIELD_NAMES: readonly string[] = ['_fts', '_fts_text'];
const INTERNAL_FIELD_NAMES_LOWER = new Set(INTERNAL_FIELD_NAMES.map((name) => name.toLowerCase()));

function validateTableSchemas(tables: Record<string, TableConfig>, label: string): void {
  for (const [tableName, tableConfig] of Object.entries(tables)) {
    for (const ftsField of tableConfig.fts ?? []) {
      if (INTERNAL_FIELD_NAMES_LOWER.has(ftsField.toLowerCase())) {
        throw new Error(
          `${label} table '${tableName}': FTS field '${ftsField}' is reserved for internal search state.`,
        );
      }
    }
    if (!tableConfig.schema) continue;
    for (const [field, def] of Object.entries(tableConfig.schema)) {
      if (INTERNAL_FIELD_NAMES_LOWER.has(field.toLowerCase())) {
        throw new Error(
          `${label} table '${tableName}.${field}': field name '${field}' is reserved for internal search state.`,
        );
      }
      // Auto-fields: only `false` (disable) is allowed, type override is blocked
      const canonicalAuto = AUTO_FIELD_BY_LOWER.get(field.toLowerCase());
      if (canonicalAuto !== undefined) {
        if (field !== canonicalAuto) {
          throw new Error(
            `${label} table '${tableName}.${field}': field name '${field}' conflicts with auto-field '${canonicalAuto}'.`,
          );
        }
        if (def !== false) {
          throw new Error(
            `${label} table '${tableName}.${field}': auto-field '${field}' cannot be type-overridden. ` +
              `Use '${field}: false' to disable it, or omit it to use the default.`,
          );
        }
        continue;
      }
      if (def === false) continue;
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        throw new Error(`${label} table '${tableName}.${field}': field definition must be an object or false.`);
      }
      if (!def.type) {
        throw new Error(`${label} table '${tableName}.${field}': 'type' is required.`);
      }
      if (!VALID_FIELD_TYPES.includes(def.type)) {
        throw new Error(
          `${label} table '${tableName}.${field}': invalid type '${def.type}'. ` +
            `Must be one of: ${VALID_FIELD_TYPES.join(', ')}.`,
        );
      }
    }
  }
}

const SERVICE_KEY_KID_PATTERN = /^[A-Za-z0-9-]+$/;

function validateServiceKeysConfig(serviceKeys: ServiceKeysConfig): void {
  const seenKids = new Set<string>();

  for (const [index, entry] of serviceKeys.keys.entries()) {
    if (!entry.kid || typeof entry.kid !== 'string') {
      throw new Error(`serviceKeys.keys[${index}].kid is required and must be a string.`);
    }

    if (!SERVICE_KEY_KID_PATTERN.test(entry.kid)) {
      throw new Error(
        `serviceKeys.keys[${index}].kid '${entry.kid}' is invalid. ` +
          `Use letters, numbers, and hyphens only. ` +
          `Underscore is reserved by the structured key format 'jb_{kid}_{secret}'.`,
      );
    }

    if (seenKids.has(entry.kid)) {
      throw new Error(`Duplicate Service Key kid '${entry.kid}'. Each serviceKeys.keys entry must be unique.`);
    }
    seenKids.add(entry.kid);

    if (entry.tier !== 'root' && entry.tier !== 'scoped') {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): tier must be 'root' or 'scoped'.`,
      );
    }

    if (entry.tier === 'scoped' && !Array.isArray(entry.scopes)) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): scoped Service Key requires a scopes array.`,
      );
    }
    if (entry.scopes !== undefined) {
      if (!Array.isArray(entry.scopes) || entry.scopes.some((scope) => typeof scope !== 'string' || scope.trim().length === 0)) {
        throw new Error(
          `serviceKeys.keys[${index}] (${entry.kid}): scopes must be an array of non-empty strings.`,
        );
      }
    }

    if (entry.scopes?.some((scope) => typeof scope === 'string' && (scope === 'd1' || scope.startsWith('d1:')))) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): standalone D1 scopes were removed. Use table scopes for database access.`,
      );
    }
    if (entry.scopes?.some((scope) => typeof scope === 'string' && (scope === 'sql' || scope.startsWith('sql:')))) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): application SQL scopes were removed. Use table scopes for database access.`,
      );
    }

    if (entry.secretSource !== 'dashboard' && entry.secretSource !== 'inline') {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): secretSource must be 'dashboard' or 'inline'.`,
      );
    }

    if (entry.secretSource === 'dashboard' && (!entry.secretRef || typeof entry.secretRef !== 'string')) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): secretSource 'dashboard' requires a non-empty secretRef.`,
      );
    }

    if (entry.secretSource === 'inline' && (!entry.inlineSecret || typeof entry.inlineSecret !== 'string')) {
      throw new Error(
        `serviceKeys.keys[${index}] (${entry.kid}): secretSource 'inline' requires a non-empty inlineSecret.`,
      );
    }

    if (entry.constraints !== undefined) {
      if (!entry.constraints || typeof entry.constraints !== 'object' || Array.isArray(entry.constraints)) {
        throw new Error(
          `serviceKeys.keys[${index}] (${entry.kid}): constraints must be a plain object.`,
        );
      }
      const { expiresAt, env, ipCidr, ...unsupported } = entry.constraints as Record<string, unknown>;
      const unsupportedKeys = Object.keys(unsupported);
      if (unsupportedKeys.length > 0) {
        throw new Error(
          `serviceKeys.keys[${index}] (${entry.kid}): unsupported constraint(s): ${unsupportedKeys.join(', ')}.`,
        );
      }
      if (expiresAt !== undefined) {
        if (typeof expiresAt !== 'string' || !expiresAt.trim() || !Number.isFinite(new Date(expiresAt).getTime())) {
          throw new Error(
            `serviceKeys.keys[${index}] (${entry.kid}): constraints.expiresAt must be a valid date string.`,
          );
        }
      }
      if (env !== undefined) {
        if (!Array.isArray(env) || env.length === 0 || env.some((v) => typeof v !== 'string' || !v.trim())) {
          throw new Error(
            `serviceKeys.keys[${index}] (${entry.kid}): constraints.env must be a non-empty array of strings.`,
          );
        }
      }
      if (ipCidr !== undefined) {
        if (!Array.isArray(ipCidr) || ipCidr.length === 0 || ipCidr.some((v) => typeof v !== 'string' || !/^[^/\s]+\/\d+$/.test(v.trim()))) {
          throw new Error(
            `serviceKeys.keys[${index}] (${entry.kid}): constraints.ipCidr must be a non-empty array of CIDR strings.`,
          );
        }
      }
    }
  }
}

function validateCloudflareConfig(cloudflare: CloudflareConfig): void {
  if (cloudflare.extraCrons === undefined) return;
  if (!Array.isArray(cloudflare.extraCrons)) {
    throw new Error('cloudflare.extraCrons must be an array of cron strings.');
  }

  for (const [index, cron] of cloudflare.extraCrons.entries()) {
    if (typeof cron !== 'string' || cron.trim().length === 0) {
      throw new Error(`cloudflare.extraCrons[${index}] must be a non-empty cron string.`);
    }
    try {
      normalizeCronExpression(cron);
    } catch (error) {
      throw new Error(
        `cloudflare.extraCrons[${index}] is not a portable FlareBase cron: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

export function defineConfig(config: FlareBaseConfig): FlareBaseConfig {
  config = materializeConfig(config);

  if (config.frontend !== undefined) {
    if (!config.frontend || typeof config.frontend !== 'object' || Array.isArray(config.frontend)) {
      throw new Error('frontend must be an object.');
    }
    if (typeof config.frontend.directory !== 'string' || config.frontend.directory.trim().length === 0) {
      throw new Error('frontend.directory must be a non-empty string.');
    }
    if (config.frontend.mountPath !== undefined) {
      validateFrontendMountPath(config.frontend.mountPath);
    }
    if (config.frontend.spaFallback !== undefined && typeof config.frontend.spaFallback !== 'boolean') {
      throw new Error('frontend.spaFallback must be a boolean.');
    }
    if (config.frontend.headers !== undefined) {
      validateCustomHeaders(config.frontend.headers, 'frontend.headers', FRONTEND_FORBIDDEN_HEADERS);
    }
  }

  validateAdminConfig(config);

  if (config.homepage !== undefined && typeof config.homepage !== 'function') {
    if (!config.homepage || typeof config.homepage !== 'object' || Array.isArray(config.homepage)) {
      throw new Error('homepage must be an object or handler function.');
    }
    const modes = ['html', 'text', 'json', 'redirect', 'handler'].filter(
      (key) => (config.homepage as Record<string, unknown>)[key] !== undefined,
    );
    if (modes.length !== 1) {
      throw new Error('homepage must specify exactly one of html, text, json, redirect, or handler.');
    }
    if (config.homepage.html !== undefined && typeof config.homepage.html !== 'string') {
      throw new Error('homepage.html must be a string.');
    }
    if (config.homepage.text !== undefined && typeof config.homepage.text !== 'string') {
      throw new Error('homepage.text must be a string.');
    }
    if (
      config.homepage.json !== undefined
      && (!config.homepage.json || typeof config.homepage.json !== 'object' || Array.isArray(config.homepage.json))
    ) {
      throw new Error('homepage.json must be an object.');
    }
    if (config.homepage.redirect !== undefined) {
      validateAdminSafeUrl(config.homepage.redirect, 'homepage.redirect');
    }
    if (config.homepage.handler !== undefined && typeof config.homepage.handler !== 'function') {
      throw new Error('homepage.handler must be a function.');
    }
    if (config.homepage.status !== undefined) {
      const status = config.homepage.status;
      if (config.homepage.redirect !== undefined) {
        if (!Number.isInteger(status) || status < 300 || status > 399) {
          throw new Error('homepage.status must be a 3xx integer when redirect is set.');
        }
      } else if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('homepage.status must be an integer between 100 and 599.');
      }
    }
    if (config.homepage.headers !== undefined) {
      validateCustomHeaders(config.homepage.headers, 'homepage.headers', HOMEPAGE_FORBIDDEN_HEADERS);
    }
  }

  if (config.serviceKeys?.keys !== undefined) {
    if (!Array.isArray(config.serviceKeys.keys)) {
      throw new Error('serviceKeys.keys must be an array.');
    }
    validateServiceKeysConfig(config.serviceKeys);
  }
  if (config.cloudflare) {
    validateCloudflareConfig(config.cloudflare);
  }

  if (config.captcha !== undefined && typeof config.captcha !== 'boolean') {
    if (!config.captcha || typeof config.captcha !== 'object' || Array.isArray(config.captcha)) {
      throw new Error('captcha must be a boolean or an object.');
    }
    if (typeof config.captcha.siteKey !== 'string' || config.captcha.siteKey.trim().length === 0) {
      throw new Error('captcha.siteKey must be a non-empty string.');
    }
    if (
      config.captcha.secretKey !== undefined
      && (typeof config.captcha.secretKey !== 'string' || config.captcha.secretKey.trim().length === 0)
    ) {
      throw new Error('captcha.secretKey must be a non-empty string when provided.');
    }
    if (config.captcha.hostnames !== undefined) {
      if (
        !Array.isArray(config.captcha.hostnames)
        || config.captcha.hostnames.length === 0
        || config.captcha.hostnames.length > 10
        || config.captcha.hostnames.some(
          (hostname) => typeof hostname !== 'string' || normalizeCaptchaHostname(hostname) === null,
        )
      ) {
        throw new Error('captcha.hostnames must contain 1-10 exact hostnames without schemes, ports, paths, or wildcards.');
      }
    }
    if (
      config.captcha.failMode !== undefined
      && !['open', 'closed'].includes(config.captcha.failMode)
    ) {
      throw new Error("captcha.failMode must be 'open' or 'closed'.");
    }
    if (
      config.captcha.siteverifyTimeout !== undefined
      && (
        !Number.isInteger(config.captcha.siteverifyTimeout)
        || config.captcha.siteverifyTimeout < 250
        || config.captcha.siteverifyTimeout > 30_000
      )
    ) {
      throw new Error('captcha.siteverifyTimeout must be an integer between 250 and 30000 milliseconds.');
    }
  }
  if (config.captcha) {
    const captchaHostnames = resolveCaptchaHostnames(config);
    if (captchaHostnames.length > 10) {
      throw new Error('captcha resolves to more than 10 exact hostnames, which Turnstile does not support.');
    }
    if (config.release === true && captchaHostnames.length === 0) {
      throw new Error(
        'Release CAPTCHA requires at least one exact hostname via captcha.hostnames, '
        + 'baseUrl, CORS origins, auth redirects, or passkey origins.',
      );
    }
    if (
      config.release === true
      && typeof config.captcha === 'object'
      && config.captcha.failMode === 'open'
    ) {
      throw new Error('Release CAPTCHA cannot use failMode: open. Use failMode: closed or omit it.');
    }
    if (
      config.release === true
      && typeof config.captcha === 'object'
      && config.captcha.secretKey !== undefined
    ) {
      throw new Error(
        'Release CAPTCHA cannot embed captcha.secretKey in config. '
        + 'Provide TURNSTILE_SECRET as a runtime/Workers secret instead.',
      );
    }
  }

  const authCookie = config.auth?.session?.cookie;
  if (authCookie !== undefined) {
    if (!authCookie || typeof authCookie !== 'object' || Array.isArray(authCookie)) {
      throw new Error('auth.session.cookie must be an object.');
    }
    if (typeof authCookie.enabled !== 'boolean') {
      throw new Error('auth.session.cookie.enabled must be a boolean.');
    }
    if (authCookie.name !== undefined) {
      if (!isValidAuthCookieBaseName(authCookie.name)) {
        throw new Error(
          'auth.session.cookie.name must be a 1-64 character cookie-safe base name without a reserved prefix or the reserved admin cookie name.',
        );
      }
    }
    if (authCookie.legacyNames !== undefined) {
      if (!Array.isArray(authCookie.legacyNames) || authCookie.legacyNames.length > 16) {
        throw new Error(
          'auth.session.cookie.legacyNames must be an array of at most 16 cookie-safe base names.',
        );
      }
      const names = new Set<string>();
      for (const name of authCookie.legacyNames) {
        if (!isValidAuthCookieBaseName(name)) {
          throw new Error(
            'auth.session.cookie.legacyNames must contain only 1-64 character cookie-safe base names without a reserved prefix or the reserved admin cookie name.',
          );
        }
        if (name === (authCookie.name ?? 'flarebase-refresh')) {
          throw new Error('auth.session.cookie.legacyNames must not contain the current cookie name.');
        }
        if (names.has(name)) {
          throw new Error('auth.session.cookie.legacyNames must not contain duplicates.');
        }
        names.add(name);
      }
    }
    if (
      authCookie.sameSite !== undefined
      && !['strict', 'lax', 'none'].includes(authCookie.sameSite)
    ) {
      throw new Error("auth.session.cookie.sameSite must be 'strict', 'lax', or 'none'.");
    }
  }

  validateTableSchemas(resolveDatabaseTables(config), 'database');

  validateRoomConfig(config);

  validateActorsConfig(config, { allowStrippedFunctions: false });

  Object.defineProperty(config, MATERIALIZED_CONFIG, {
    value: true,
    enumerable: false,
    configurable: false,
  });

  return config;
}
