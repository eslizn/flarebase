import type { CloudflareDeploymentCleanup } from './cloudflare/deploy-destroy-types.js';
import { isR2BucketName, isR2CreationDate, isR2Jurisdiction, ownedTurnstileIdentity, parseWorkerOwnership, type R2BucketGeneration, type TurnstileIdentity, type WorkerIdentity, type WorkerOwnership } from '@flarebase/shared';

export interface DeployManifest {
  version: number;
  accountId: string;
  worker: { name: string; url: string; ownership?: WorkerOwnership };
  resources: Array<{
    type: string;
    name: string;
    binding?: string;
    id?: string;
    managed?: boolean;
    source?: string;
    metadata?: {
      resourceName?: string; primaryD1Ownership?: string; kvOwnership?: string;
      vectorizeOwnership?: string; vectorizeCreatedOn?: string; vectorizeOwnershipTag?: string;
      legacyOwnershipUnverified?: boolean;
      r2Ownership?: string; r2CreationDate?: string; jurisdiction?: string;
      siteKey?: string; turnstileOwnership?: string; turnstileCreatedOn?: string; turnstileWorkerId?: string;
    };
  }>;
}

const hexId = /^[a-f0-9]{32}$/i;
const uuid = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const identifier = /^[a-z0-9][a-z0-9-]{0,62}$/;
const validBinding = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const format = 'lean-core-v1';

type ManagedVectorize = { id: string; binding: string; createdOn: string; tag: string };

function vectorizeIdentity(record: DeployManifest['resources'][number]): ManagedVectorize {
  const metadata = record.metadata;
  if (record.type !== 'vectorize' || record.managed !== true || record.source !== 'created'
    || metadata?.vectorizeOwnership !== format || metadata.legacyOwnershipUnverified === true
    || typeof record.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(record.id)
    || typeof record.binding !== 'string' || !validBinding.test(record.binding)
    || typeof metadata.vectorizeCreatedOn !== 'string' || !Number.isFinite(Date.parse(metadata.vectorizeCreatedOn))
    || typeof metadata.vectorizeOwnershipTag !== 'string' || !/^flarebase:lean-core-v1:[a-f0-9]{32}$/.test(metadata.vectorizeOwnershipTag)) {
    throw new Error('The deploy manifest contains an unverified Vectorize index.');
  }
  return { id: record.id, binding: record.binding, createdOn: metadata.vectorizeCreatedOn, tag: metadata.vectorizeOwnershipTag };
}

export async function verifySelfDestructVectorize(
  record: DeployManifest['resources'][number], management: CloudflareDeploymentCleanup,
): Promise<string> {
  const { id, createdOn, tag } = vectorizeIdentity(record);
  await management.verifyVectorIndex({ name: id, createdOn, reservationTag: tag });
  return id;
}

/** The Dashboard path cannot bypass CLI's D1, KV, Vectorize and R2 ownership boundary. */
export async function verifySelfDestructStorage(
  manifest: DeployManifest, accountId: string, management: CloudflareDeploymentCleanup,
): Promise<{ worker: WorkerIdentity; buckets: R2BucketGeneration[]; turnstile: TurnstileIdentity | null }> {
  if (manifest?.version !== 2 || !hexId.test(accountId) || typeof manifest.accountId !== 'string'
    || accountId.toLowerCase() !== manifest.accountId.toLowerCase()
    || typeof manifest.worker?.name !== 'string' || !identifier.test(manifest.worker.name)
    || !Array.isArray(manifest.resources) || manifest.resources.length > 10_000
    || manifest.resources.some(resource => !resource || typeof resource !== 'object')) {
    throw new Error('The deploy manifest does not belong to this authenticated Cloudflare account.');
  }

  const ownership = parseWorkerOwnership(manifest.worker.ownership);
  if (!ownership) throw new Error('The deploy manifest has no verified Worker ownership.');
  const worker = { name: manifest.worker.name, id: ownership.id, createdOn: ownership.createdOn };
  if (manifest.resources.some(resource => resource.type === 'hyperdrive')) {
    throw new Error('The deploy manifest contains a retired Hyperdrive resource.');
  }

  const databases = manifest.resources.filter(r => r.type === 'd1_database');
  const kv = manifest.resources.filter(r => r.type === 'kv_namespace' && r.managed !== false);
  const primary = databases[0];
  if (databases.length !== 1 || primary?.binding !== 'DB' || primary.name !== 'primary'
    || primary.managed !== true || primary.source !== 'created'
    || primary.metadata?.primaryD1Ownership !== format || typeof primary.id !== 'string' || !uuid.test(primary.id)
    || typeof primary.metadata?.resourceName !== 'string' || !identifier.test(primary.metadata.resourceName)
    || kv.filter(r => r.binding === 'KV').length !== 1) {
    throw new Error('The deploy manifest has no verified primary D1 and internal KV ownership.');
  }

  const seenIds = new Set<string>();
  const seenBindings = new Set<string>();
  const namespaces: Array<{ id: string; title: string }> = [];
  for (const r of kv) {
    if (r.managed !== true || r.source !== 'created' || r.metadata?.kvOwnership !== format
      || typeof r.binding !== 'string' || !validBinding.test(r.binding) || seenBindings.has(r.binding)
      || typeof r.id !== 'string' || !hexId.test(r.id) || seenIds.has(r.id.toLowerCase())
      || typeof r.metadata.resourceName !== 'string' || !identifier.test(r.metadata.resourceName)) {
      throw new Error('The deploy manifest contains an unverified KV namespace.');
    }
    seenBindings.add(r.binding);
    seenIds.add(r.id.toLowerCase());
    namespaces.push({ id: r.id, title: r.metadata.resourceName });
  }

  const vectorize = manifest.resources.filter(r => r.type === 'vectorize' && r.managed !== false);
  const indexes = new Set<string>();
  const vectorBindings = new Set<string>();
  for (const record of vectorize) {
    const identity = vectorizeIdentity(record);
    if (indexes.has(identity.id) || vectorBindings.has(identity.binding)) throw new Error('The deploy manifest contains ambiguous Vectorize ownership.');
    indexes.add(identity.id);
    vectorBindings.add(identity.binding);
  }

  const buckets: R2BucketGeneration[] = [];
  const bucketBindings = new Set<string>();
  for (const record of manifest.resources.filter(r => r.type === 'r2_bucket')) {
    const metadata = record.metadata;
    if (record.managed !== true || record.source !== 'created'
      || metadata?.r2Ownership !== format || metadata.legacyOwnershipUnverified === true
      || !isR2BucketName(record.id) || record.id !== record.name || !isR2CreationDate(metadata.r2CreationDate)
      || !isR2Jurisdiction(metadata.jurisdiction)
      || typeof record.binding !== 'string' || !validBinding.test(record.binding) || bucketBindings.has(record.binding)
      || buckets.some(bucket => bucket.name === record.id)) {
      throw new Error('The deploy manifest contains an unverified R2 bucket.');
    }
    bucketBindings.add(record.binding);
    buckets.push({ name: record.id, jurisdiction: metadata.jurisdiction, creationDate: metadata.r2CreationDate });
  }

  const widgets = manifest.resources.filter(resource => resource.type === 'turnstile_widget'
    && !(resource.source === 'manual' && resource.managed === false));
  const turnstile = widgets.length === 1 ? ownedTurnstileIdentity(widgets[0], worker) : null;
  if (widgets.length > 0 && !turnstile) throw new Error('The deploy manifest has an unverified or ambiguous Turnstile widget.');

  await management.verifyWorker(worker);
  await management.verifyDatabase({ id: primary.id, name: primary.metadata.resourceName });
  for (const entry of namespaces) await management.verifyKv({ id: entry.id, name: entry.title });
  for (const record of vectorize) await verifySelfDestructVectorize(record, management);
  for (const bucket of buckets) await management.verifyBucket(bucket);
  if (turnstile) await management.verifyCaptcha(turnstile);
  return { worker, buckets, turnstile };
}

/** Apply the verified deletion plan. The framework's KV manifest stays available
 * until the Worker has been removed; R2 failure stops before other writes.
 */
export async function destroyVerifiedDeployment(
  manifest: DeployManifest,
  verified: Awaited<ReturnType<typeof verifySelfDestructStorage>>,
  management: CloudflareDeploymentCleanup,
): Promise<{ success: boolean; deleted: string[]; failed: Array<{ resource: string; error: string }>; message: string }> {
  const deleted: string[] = [];
  const failed: Array<{ resource: string; error: string }> = [];
  const resources = manifest.resources.filter((r) => r.managed !== false);

  // Remove the verified Cloudflare buckets directly; never clear an unrelated runtime STORAGE binding.
  if (verified.buckets.length > 0) {
    for (const bucket of verified.buckets) {
      const label = `R2 ${bucket.name}`;
      try {
        await management.deleteBucket(bucket, true);
        deleted.push(label);
      } catch (error) {
        failed.push({ resource: label, error: error instanceof Error ? error.message : 'Cloudflare did not confirm R2 cleanup.' });
        return { success: false, deleted, failed, message: 'R2 cleanup stopped destruction before other resources were deleted.' };
      }
    }
  }

  // Delete order: R2 → D1 → Vectorize → Turnstile → Worker → KV (last).
  for (const r of resources) {
    if (r.type === 'd1_database' && r.id) {
      const label = `D1 ${r.name}`;
      const result = await management.deleteVerifiedDatabase(r.id);
      if (result.ok) deleted.push(label);
      else failed.push({ resource: label, error: result.error ?? 'Unknown Cloudflare API error while deleting this resource.' });
    }
  }

  for (const r of resources) {
    if (r.type === 'vectorize') {
      const label = `Vectorize ${r.name}`;
      try {
        const indexName = await verifySelfDestructVectorize(r, management);
        const result = await management.deleteVerifiedVectorIndex(indexName);
        if (result.ok) deleted.push(label);
        else failed.push({ resource: label, error: result.error ?? 'Cloudflare did not confirm Vectorize deletion.' });
      } catch {
        failed.push({ resource: label, error: 'Vectorize ownership could not be verified immediately before deletion.' });
      }
    }
  }

  if (verified.turnstile) {
    const label = `Turnstile ${verified.turnstile.name}`;
    try {
      await management.deleteCaptcha(verified.turnstile);
      deleted.push(label);
    } catch {
      failed.push({ resource: label, error: 'Cloudflare did not confirm the owned widget or its deletion.' });
    }
  }

  // Worker is deleted before KV (takes down DOs, secrets, crons automatically)
  const workerLabel = `Worker ${verified.worker.name}`;
  try {
    await management.deleteWorker(verified.worker);
    deleted.push(workerLabel);
  } catch (error) {
    failed.push({ resource: workerLabel, error: error instanceof Error ? error.message : 'Cloudflare did not confirm Worker deletion.' });
    return { success: false, deleted, failed, message: 'Worker cleanup failed. The internal KV has been retained.' };
  }

  // KV deleted last — manifest stays available for retry on partial failure
  for (const r of resources) {
    if (r.type === 'kv_namespace' && r.id) {
      const label = `KV ${r.name}`;
      const result = await management.deleteVerifiedKv(r.id);
      if (result.ok) deleted.push(label);
      else failed.push({ resource: label, error: result.error ?? 'Unknown Cloudflare API error while deleting this resource.' });
    }
  }

  const allOk = failed.length === 0;
  const message = allOk
    ? `All resources destroyed. ${deleted.length} resources deleted.`
    : `Partial destruction: ${deleted.length} deleted, ${failed.length} failed.`;

  return { success: allOk, deleted, failed, message };
}
