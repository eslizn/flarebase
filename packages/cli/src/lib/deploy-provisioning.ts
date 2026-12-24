import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindCloudflareDeploy } from './bind-cloudflare-deploy.js';
import {
  readCloudflareDeployManifest,
  type CloudflareResourceRecord,
} from './cloudflare-deploy-manifest.js';
import { ensureKvOwnership, type KvBindingPlan } from './cloudflare-kv-ownership.js';
import { planR2Bindings, type R2Binding } from './cloudflare-r2-ownership.js';
import { type VectorizeBinding } from './cloudflare-vectorize-ownership.js';
import { parseWranglerResourceConfig } from './cloudflare-wrangler-resources.js';
import { type WranglerResourceRunner } from './cloudflare/deploy.js';
import { ensurePrimaryD1Ownership, type PrimaryD1Target } from './primary-d1-ownership.js';
import { resolveDeclaredPrimaryD1DatabaseName } from './project-runtime.js';
import { readLocalWranglerConfig } from './wrangler.js';

// ─── KV/D1/Vectorize Auto-Provisioning ───

export function dedupeBindingConfigs<T extends { binding: string }>(
  config: Record<string, T>,
): Record<string, T> {
  const deduped: Record<string, T> = {};
  const seenBindings = new Set<string>();

  for (const [name, value] of Object.entries(config)) {
    if (!value || typeof value.binding !== 'string' || !value.binding.trim()) {
      throw new Error(`Resource '${name}' must declare a non-empty binding.`);
    }
    if (seenBindings.has(value.binding)) continue;
    deduped[name] = value;
    seenBindings.add(value.binding);
  }

  return deduped;
}

export function assertRequiredBindingCoverage(
  resourceType: string,
  expectedBindings: Iterable<string>,
  bindings: Array<{ binding?: string }>,
): void {
  const actual = new Set(bindings.map((binding) => binding.binding).filter(Boolean));
  const missing = [...expectedBindings].filter((binding) => !actual.has(binding));
  if (missing.length > 0) {
    throw new Error(
      `Required ${resourceType} binding(s) were not provisioned: ${missing.join(', ')}. Deployment aborted.`,
    );
  }
}

export function assertWorkerIdentityContinuity(
  previousManifest: ReturnType<typeof readCloudflareDeployManifest>,
  currentWorkerName: string,
): void {
  const previousWorkerName = previousManifest?.worker.name.trim();
  const currentName = currentWorkerName.trim();
  if (
    !previousWorkerName
    || previousWorkerName.toLowerCase() === currentName.toLowerCase()
  ) return;

  throw new Error(
    `Cloudflare Worker identity changed from '${previousWorkerName}' to '${currentName}'. `
    + 'Deploying under a new Worker name creates separate Durable Object storage and can make existing data appear lost. '
    + 'Use a fresh, isolated project for a different Worker; keep this manifest with the existing deployment.',
  );
}

export function dedupeManifestResources(resources: CloudflareResourceRecord[]): CloudflareResourceRecord[] {
  const seen = new Map<string, CloudflareResourceRecord>();

  for (const resource of resources) {
    const logicalName = resource.binding ?? resource.name;
    const key = [resource.type, logicalName].join(':');
    seen.set(key, resource);
  }

  return Array.from(seen.values());
}

export function provisionKvNamespaces(
  plan: KvBindingPlan,
  projectDir: string,
  target: PrimaryD1Target,
  manifest: ReturnType<typeof readCloudflareDeployManifest>,
  runner?: WranglerResourceRunner,
  wranglerPath = join(projectDir, 'wrangler.toml'),
  requireRecorded = false,
) {
  const { kv } = bindCloudflareDeploy({
    accountId: target.accountId, resourceConfig: { cwd: projectDir, configPath: wranglerPath }, runResource: runner,
  });
  return ensureKvOwnership({
    projectDir, target, manifest, plan, requireRecorded,
    list: () => kv.list().map(({ id, name }) => ({ id, title: name })),
    create: title => kv.create(title).id,
  });
}

export async function assertLeanCoreWranglerStorage(
  wranglerPath: string,
  expected?: PrimaryD1Target & {
    id?: string; databaseName?: string; kv?: KvBindingPlan['external']; vectorize?: VectorizeBinding[]; r2?: R2Binding[];
  },
) {
  if (process.env.CLOUDFLARE_ENV?.trim()) {
    throw new Error('Lean Core deployment uses a single Worker. Unset CLOUDFLARE_ENV.');
  }

  // Use the pinned Wrangler parser too: quoted keys, dotted TOML keys, or inline
  // values can have storage semantics the template rewriter does not recognize.
  const { rawConfig, redirected } = readLocalWranglerConfig(wranglerPath);
  if (redirected) throw new Error('Lean Core deploy does not use redirected Wrangler configuration.');
  if (expected && (rawConfig.name !== expected.workerName
    || rawConfig.account_id?.toLowerCase() !== expected.accountId.toLowerCase())) {
    throw new Error('The Wrangler config does not match the selected Cloudflare account and Worker.');
  }
  const namedEnvironments = Object.values(rawConfig.env ?? {});
  const environmentHas = (key: string) => namedEnvironments.some(env =>
    env !== null && typeof env === 'object' && Object.hasOwn(env, key));
  if (rawConfig.hyperdrive !== undefined || environmentHas('hyperdrive')) {
    throw new Error('Hyperdrive bindings are not supported by the Lean Core deploy path.');
  }

  const databases = rawConfig.d1_databases ?? [];
  const rewriterBindings = parseWranglerResourceConfig(readFileSync(wranglerPath, 'utf8'));
  if (!Array.isArray(databases) || databases.length !== rewriterBindings.d1Databases.length
    || (rawConfig.d1_databases !== undefined && databases.length !== 1) || environmentHas('d1_databases')
    || databases.some(db => !db || db.binding !== 'DB' || !db.database_name
      || Object.keys(db).some(key => !['binding', 'database_name', 'database_id'].includes(key))
      || db.database_id !== (expected?.id ?? 'local'))) {
    throw new Error('Lean Core deploy does not adopt Wrangler D1 bindings. Keep only the DB placeholder with database_id = "local"; CLI-managed D1 ownership is stored separately.');
  }
  if (expected?.id && (databases.length !== 1 || databases[0].database_name !== expected.databaseName)) {
    throw new Error('The generated Wrangler config must bind exactly the verified primary DB.');
  }

  const kvBindings = rawConfig.kv_namespaces ?? [];
  if (environmentHas('kv_namespaces') || !Array.isArray(kvBindings)
    || (rawConfig.kv_namespaces !== undefined && kvBindings.length === 0)
    || rewriterBindings.kvNamespaces.length !== kvBindings.length) {
    throw new Error('Use root [[kv_namespaces]] blocks for Lean Core deployment.');
  }
  if (expected?.kv) {
    if (kvBindings.length !== expected.kv.length || expected.kv.some(({ binding, id }) => {
      const matching = kvBindings.filter(entry => entry?.binding === binding);
      return matching.length !== 1 || matching[0].id?.toLowerCase() !== id.toLowerCase();
    })) {
      throw new Error('The generated Wrangler config does not match the verified KV bindings.');
    }
  }
  const vectorize = rawConfig.vectorize ?? [];
  if (environmentHas('vectorize') || !Array.isArray(vectorize)
    || (rawConfig.vectorize !== undefined && vectorize.length === 0)
    || rewriterBindings.vectorizeIndexes.length !== vectorize.length) {
    throw new Error('Use root [[vectorize]] blocks for Lean Core deployment.');
  }
  if (expected?.vectorize && (vectorize.length !== expected.vectorize.length || expected.vectorize.some(({ binding, indexName }) => {
    const entries = vectorize.filter(entry => entry?.binding === binding);
    return entries.length !== 1 || entries[0].index_name !== indexName;
  }))) {
    throw new Error('The generated Wrangler config does not match the verified Vectorize bindings.');
  }
  const r2 = planR2Bindings(rawConfig.r2_buckets);
  if (environmentHas('r2_buckets') || (rawConfig.r2_buckets !== undefined && r2.length === 0)
    || rewriterBindings.r2Buckets.length !== r2.length) {
    throw new Error('Use root [[r2_buckets]] blocks for Lean Core deployment.');
  }
  if (expected?.r2 && (r2.length !== expected.r2.length || expected.r2.some(entry =>
    !r2.some(actual => actual.binding === entry.binding && actual.name === entry.name && actual.jurisdiction === entry.jurisdiction)))) {
    throw new Error('The generated Wrangler config does not match the verified R2 bindings.');
  }
  return { kv: rawConfig.kv_namespaces, vectorize: rawConfig.vectorize, r2 };
}

export function provisionPrimaryD1(
  projectDir: string,
  target: PrimaryD1Target,
  previousManifest: ReturnType<typeof readCloudflareDeployManifest>,
  runner?: WranglerResourceRunner,
  wranglerPath = join(projectDir, 'wrangler.toml'),
  requireRecorded = false,
) {
  const { database } = bindCloudflareDeploy({
    accountId: target.accountId, resourceConfig: { cwd: projectDir, configPath: wranglerPath }, runResource: runner,
  });
  const databaseName = target.databaseName?.trim()
    || resolveDeclaredPrimaryD1DatabaseName(projectDir, target.workerName);
  return ensurePrimaryD1Ownership({
    projectDir, target: { ...target, databaseName }, previousManifest, requireRecorded,
    list: () => database.list().map(({ id, name }) => ({ uuid: id, name })),
    create: name => database.create(name).id,
  });
}
