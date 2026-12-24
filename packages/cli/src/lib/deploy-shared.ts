import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeCronExpression } from '@flarebase/shared';
import {
  buildManagedD1DatabaseName,
  extractWranglerWorkerName,
} from './managed-resource-names.js';
import {
  assertNoProtectedWranglerRuntimeSelectors,
  ensureManagedAssetsBlock,
  ensureRequiredCompatibilityFlags,
  ensureWranglerVars,
  isSafeWorkerBindingName,
  normalizeLegacyFlareBaseAssetsDirectory,
  stripTomlComment,
  transformTomlSections,
} from './wrangler-toml-utils.js';
import { MANAGED_DO_SPECS } from './managed-do-wrangler.js';
import { parseWranglerResourceConfig } from './cloudflare-wrangler-resources.js';
import { readLocalWranglerConfig } from './wrangler.js';

export {
  assertNoProtectedWranglerRuntimeSelectors,
  isSafeWorkerBindingName,
  normalizeLegacyFlareBaseAssetsDirectory,
};
export {
  ACTORS_MIGRATION_TAG,
  AUTH_MIGRATION_TAG,
  DATABASE_LIVE_MIGRATION_TAG,
  LOGS_MIGRATION_TAG,
  MANAGED_DO_MIGRATION_TAGS,
  MANAGED_DO_SPECS,
  ROOMS_MIGRATION_TAG,
  TABLE_STORAGE_MIGRATION_TAG,
  configureManagedDoWrangler,
  configureTableStorageWrangler,
  hasAnyManagedDoSelection,
  resolveManagedDoSelection,
  type ManagedDoKey,
  type ManagedDoSpec,
  type ManagedDoWranglerSelection,
} from './managed-do-wrangler.js';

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

