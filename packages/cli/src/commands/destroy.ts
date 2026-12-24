import { planMigrationOrderCleanup } from '../lib/table-storage-migrations.js';
import { ownedTurnstileIdentity } from '@flarebase/shared';
import { bindCloudflareDeploy } from '../lib/bind-cloudflare-deploy.js';
import { Command } from 'commander';
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import chalk from 'chalk';
import { ensureCloudflareAuth, resolveApiToken } from '../lib/cf-auth.js';
import {
  assertCloudflareAccountContinuity,
  getCloudflareDeployManifestPath,
  readCloudflareDeployManifest,
  type CloudflareDeployManifest,
  type CloudflareResourceRecord,
} from '../lib/cloudflare-deploy-manifest.js';
import { raiseCliError, raiseNeedsInput } from '../lib/agent-contract.js';
import { isJson, isNonInteractive } from '../lib/cli-context.js';
import {
  isOwnedPrimaryD1Resource,
  resolveCompletedPrimaryD1,
} from '../lib/primary-d1-ownership.js';

import {
  isOwnedKv, ownedKvRecords,
} from '../lib/cloudflare-kv-ownership.js';

import {
  isOwnedVectorize, ownedVectorizeRecords, vectorIndexProof,
} from '../lib/cloudflare-vectorize-ownership.js';

import { isOwnedR2, ownedR2Records, r2Generation } from '../lib/cloudflare-r2-ownership.js';

import { ownedTurnstileFromManifest } from '../lib/cloudflare-turnstile-ownership.js';
import { requireWorkerOwnership } from '../lib/cloudflare-worker-ownership.js';

interface DestroyResult {
  deleted: string[];
  skipped: string[];
  failures: Array<{ label: string; message: string }>;
}

interface DestroyOptions {
  dryRun?: boolean;
  purgeStorage?: boolean;
  yes?: boolean;
}

function listOwnedDestroyResources(manifest: CloudflareDeployManifest): CloudflareResourceRecord[] {
  return manifest.resources.filter(resource => {
    switch (resource.type) {
      case 'd1_database': return isOwnedPrimaryD1Resource(resource);
      case 'kv_namespace': return isOwnedKv(resource);
      case 'vectorize': return isOwnedVectorize(resource);
      case 'r2_bucket': return isOwnedR2(resource);
      case 'turnstile_widget': return !!ownedTurnstileIdentity(resource);
      case 'hyperdrive': return false;
    }
  });
}

function extractExecErrorFull(error: unknown): string {
  if (error && typeof error === 'object') {
    const stderr = 'stderr' in error ? String((error as { stderr?: Buffer | string }).stderr ?? '').trim() : '';
    if (stderr) return stderr;

    const stdout = 'stdout' in error ? String((error as { stdout?: Buffer | string }).stdout ?? '').trim() : '';
    if (stdout) return stdout;
  }

  return error instanceof Error ? error.message : String(error);
}

function extractExecErrorMessage(error: unknown): string {
  const full = extractExecErrorFull(error);
  // Wrangler may append a log-file path as the last line — prefer the last meaningful line.
  const lines = full.split('\n').filter(Boolean);
  return lines.at(-1) ?? full;
}

function assertDestroyManifestAuthority(
  manifest: CloudflareDeployManifest | null,
  manifestPath: string,
): asserts manifest is CloudflareDeployManifest {
  if (!manifest) {
    raiseCliError({
      code: 'destroy_manifest_required',
      message: 'Destroy requires a trusted Cloudflare deploy manifest.',
      hint: `Restore the completed Lean Core manifest at ${manifestPath}; Wrangler names do not grant delete authority.`,
    });
  }
  requireWorkerOwnership(manifest);
}

async function confirmDestroy(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolveAnswer) => {
    rl.question(message, (value) => resolveAnswer(value));
  });
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function formatDestroyPlan(workerName: string, resources: CloudflareResourceRecord[]): string[] {
  const lines: string[] = [];
  if (workerName) {
    lines.push(`Worker: ${workerName}`);
  }

  for (const resource of resources) {
    if (resource.managed === false) continue;
    const detail = resource.binding ? `${resource.name} (${resource.binding})` : resource.name;
    lines.push(`${resource.type}: ${detail}`);
  }

  return lines;
}

function isAlreadyDeletedError(message: string): boolean {
  return /not.?found|does not exist|couldn't find|could not find|could not be found|no such/i.test(message);
}

async function runDeleteStep(
  label: string,
  dryRun: boolean,
  result: DestroyResult,
  action: () => Promise<void> | void,
): Promise<void> {
  if (dryRun) {
    result.skipped.push(`[dry-run] ${label}`);
    return;
  }

  try {
    await action();
    result.deleted.push(label);
  } catch (error) {
    const full = extractExecErrorFull(error);
    if (isAlreadyDeletedError(full)) {
      result.deleted.push(`${label} (already removed)`);
    } else {
      result.failures.push({ label, message: extractExecErrorMessage(error) });
    }
  }
}

export const _internals = {
  assertDestroyManifestAuthority,
  assertCloudflareAccountContinuity,
  listOwnedDestroyResources,
  isAlreadyDeletedError,
};

function resolveProjectDir(): string {
  const cwd = resolve('.');
  const pathEntryExists = (path: string) => {
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  };
  if (pathEntryExists(getCloudflareDeployManifestPath(cwd)) || existsSync(join(cwd, 'wrangler.toml'))) {
    return cwd;
  }
  const flarebaseSubdir = join(cwd, 'flarebase');
  if (pathEntryExists(getCloudflareDeployManifestPath(flarebaseSubdir)) || existsSync(join(flarebaseSubdir, 'wrangler.toml'))) {
    return flarebaseSubdir;
  }
  return cwd;
}

export const destroyCommand = new Command('destroy')
  .description('Destroy project-scoped Cloudflare resources for this project')
  .option('--dry-run', 'Show the deletion plan without removing resources')
  .option('--purge-storage', 'Empty verified non-empty R2 buckets before deleting them')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(async (options: DestroyOptions) => {
    const projectDir = resolveProjectDir();
    const manifestPath = getCloudflareDeployManifestPath(projectDir);
    const manifest = readCloudflareDeployManifest(projectDir);
    assertDestroyManifestAuthority(manifest, manifestPath);
    const worker = requireWorkerOwnership(manifest);
    const workerName = worker.name;
    const target = { accountId: manifest.accountId, workerName };
    if (manifest.resources.some(record => record.type === 'hyperdrive')) {
      throw new Error('The manifest contains a retired Hyperdrive resource. Lean Core destroy cannot target a legacy deployment.');
    }
    const cleanupMigrationOrder = planMigrationOrderCleanup(projectDir, { ...target, workerId: worker.id });
    const primaryD1 = manifest.resources.some(resource => resource.type === 'd1_database')
      ? resolveCompletedPrimaryD1(manifest, target)
      : null;
    const ownedKv = ownedKvRecords(manifest, target);
    const ownedVectorize = ownedVectorizeRecords(manifest, target);
    const ownedR2 = ownedR2Records(manifest, target);
    const ownedTurnstile = ownedTurnstileFromManifest(manifest, worker);
    const resources = listOwnedDestroyResources(manifest);
    const isTTY = !!process.stdin.isTTY;

    const planLines = formatDestroyPlan(workerName, resources);
    if (options.purgeStorage && ownedR2.length) planLines.push('R2: purge all objects in the verified buckets before deletion');
    if (!isJson()) {
      console.log(chalk.blue(options.dryRun ? '🧹 Previewing Cloudflare destroy...' : '🧹 Destroying Cloudflare resources...'));
      console.log();
      for (const line of planLines) {
        console.log(chalk.dim(`  • ${line}`));
      }
      console.log();
    }

    if (!options.dryRun && !options.yes) {
      if (isJson() || !isTTY || isNonInteractive()) {
        raiseNeedsInput({
          code: 'destroy_confirmation_required',
          field: 'yes',
          message: 'Destroy requires explicit confirmation before deleting Cloudflare resources.',
          hint: 'Review the deletion plan, then rerun with --yes.',
          choices: [{
            label: 'Approve deletion',
            value: 'yes',
            args: ['--yes'],
            hint: 'Use only after confirming the destroy plan.',
          }],
        });
      }

      const confirmed = await confirmDestroy(`  ${chalk.cyan('Proceed with Cloudflare resource deletion?')} (y/N): `);
      if (!confirmed) {
        console.log(chalk.yellow('⚠ Destroy cancelled.'));
        return;
      }
    }

    const accountId = manifest.accountId;
    let apiToken: string | undefined;
    if (!options.dryRun) {
      const cfAuth = await ensureCloudflareAuth(projectDir, isTTY);
      assertCloudflareAccountContinuity(manifest, cfAuth.accountId, 'destroy');
      apiToken = resolveApiToken().token;
    }
    const deployment = apiToken ? bindCloudflareDeploy({ accountId, apiToken }) : null;
    const workers = deployment?.worker;
    // A replaced or renamed Worker invalidates the plan before any destructive API call.
    if (workers) await workers.verify(worker, { allowMissing: true });
    let primaryD1Present = Boolean(primaryD1);
    if (primaryD1 && !options.dryRun) {
      if (!deployment) {
        throw new Error('The authenticated Cloudflare account and API token are required to verify the primary DB before destroy.');
      }
      primaryD1Present = await deployment.database.verifyOwned(
        { id: primaryD1.id, name: primaryD1.metadata.resourceName },
        { allowMissing: true },
      );
    }
    const presentKvIds = new Set<string>(ownedKv.map((record) => record.id));
    if (ownedKv.length > 0 && !options.dryRun) {
      if (!deployment) {
        throw new Error('The authenticated Cloudflare account and API token are required to verify KV before destroy.');
      }
      for (const record of ownedKv) {
        const present = await deployment.kv.verifyOwned(
          { id: record.id, name: record.metadata.resourceName },
          { allowMissing: true },
        );
        if (!present) presentKvIds.delete(record.id);
      }
    }
    const presentVectorizeNames = new Set<string>(ownedVectorize.map((record) => record.name));
    if (ownedVectorize.length > 0 && !options.dryRun) {
      if (!deployment) {
        throw new Error('The authenticated Cloudflare account and API token are required to verify Vectorize before destroy.');
      }
      for (const record of ownedVectorize) {
        const present = await deployment.vectorIndex.verify(vectorIndexProof(record), { allowMissing: true });
        if (!present) presentVectorizeNames.delete(record.name);
      }
    }
    let turnstilePresent = Boolean(ownedTurnstile);
    if (ownedTurnstile && !options.dryRun) {
      if (!deployment) throw new Error('An API token is required for Turnstile verification.');
      turnstilePresent = await deployment.captcha.verify(ownedTurnstile, { allowMissing: true });
    }
    const r2 = ownedR2.length > 0 ? deployment?.buckets : undefined;
    if (ownedR2.length > 0 && !options.dryRun) {
      if (!r2) {
        throw new Error('The authenticated Cloudflare account and API token are required to verify R2 before destroy.');
      }
      for (const record of ownedR2) await r2.verify(r2Generation(record), { allowMissing: true });
    }
    const result: DestroyResult = { deleted: [], skipped: [], failures: [] };

    // Fail before other resource deletions when a bucket cannot be removed or its job is still active.
    for (const record of ownedR2) {
      await runDeleteStep(`R2 ${record.name}`, !!options.dryRun, result, async () => {
        if (!r2) throw new Error('An API token is required to delete verified R2.');
        await r2.deleteOwned(r2Generation(record), options.purgeStorage === true);
      });
      if (result.failures.length > 0) {
        raiseCliError({
          code: 'destroy_partial_failure',
          message: `R2 cleanup stopped destroy before other resource deletions: ${result.failures[0].message}`,
          details: { worker: workerName, ...result },
        });
      }
    }

    await runDeleteStep(`Worker ${workerName}`, !!options.dryRun, result, async () => {
      if (!workers) throw new Error('An API token is required to delete the verified Worker.');
      await workers.deleteOwned(worker);
    });
    if (result.failures.length > 0) {
      raiseCliError({
        code: 'destroy_partial_failure',
        message: `Worker cleanup stopped destroy: ${result.failures[0].message}`,
        details: { worker: workerName, ...result },
      });
    }

    if (ownedTurnstile) {
      if (!turnstilePresent) {
        result.skipped.push(`Turnstile ${ownedTurnstile.name} (already deleted)`);
      } else {
        await runDeleteStep(`Turnstile ${ownedTurnstile.name}`, !!options.dryRun, result, async () => {
          if (!deployment) throw new Error('An API token is required to delete verified Turnstile.');
          await deployment.captcha.deleteOwned(ownedTurnstile);
        });
      }
    }

    for (const record of ownedVectorize) {
      if (!presentVectorizeNames.has(record.name)) {
        result.skipped.push(`vectorize ${record.binding} (already deleted)`);
        continue;
      }
      await runDeleteStep(`vectorize ${record.binding}`, !!options.dryRun, result, async () => {
        if (!deployment) throw new Error('An API token is required to delete verified Vectorize.');
        await deployment.vectorIndex.deleteOwned(vectorIndexProof(record));
      });
    }

    // Keep the KV manifest namespace until all other resource deletions are confirmed.
    for (const record of ownedKv.sort((a, b) => Number(a.binding === 'KV') - Number(b.binding === 'KV'))) {
      if (!presentKvIds.has(record.id)) {
        result.skipped.push(`kv_namespace ${record.binding} (already deleted)`);
        continue;
      }
      if (result.failures.length > 0) {
        result.skipped.push(`kv_namespace ${record.binding} (skipped: another resource could not be removed)`);
        continue;
      }
      await runDeleteStep(`kv_namespace ${record.binding}`, !!options.dryRun, result, async () => {
        if (!deployment) throw new Error('An API token is required to delete verified KV.');
        await deployment.kv.deleteVerified(record.id);
      });
    }

    if (primaryD1) {
      if (!primaryD1Present) {
        result.skipped.push('d1_database DB (already deleted)');
      } else if (result.failures.length > 0) {
        result.skipped.push('d1_database DB (skipped: another resource could not be removed)');
      } else {
        await runDeleteStep('d1_database DB', !!options.dryRun, result, async () => {
          if (!deployment) throw new Error('An API token is required to delete the verified primary DB.');
          await deployment.database.deleteVerified(primaryD1.id);
        });
      }
    }

    if (!options.dryRun && result.failures.length === 0) {
      cleanupMigrationOrder();
      rmSync(manifestPath, { force: true });
      rmSync(join(projectDir, '.flarebase', 'secrets.json'), { force: true });
      rmSync(join(projectDir, 'flarebase-schema.lock.json'), { force: true });
    }

    if (isJson()) {
      if (result.failures.length > 0) {
        raiseCliError({
          code: 'destroy_partial_failure',
          message: `Destroy completed with ${result.failures.length} failure(s).`,
          details: {
            worker: workerName,
            deleted: result.deleted,
            skipped: result.skipped,
            failures: result.failures,
          },
        });
      }
      console.log(JSON.stringify({
        status: options.dryRun ? 'dry-run' : 'success',
        worker: workerName,
        ...(options.purgeStorage ? { purgeStorage: true } : {}),
        deleted: result.deleted,
        skipped: result.skipped,
      }));
    } else if (result.failures.length === 0) {
      console.log(chalk.green(`✓ ${options.dryRun ? 'Destroy preview complete.' : 'Cloudflare resources removed.'}`));
      if (options.dryRun) {
        console.log(chalk.dim('  Run npm run flarebase -- destroy --yes to execute.'));
      }
    } else {
      raiseCliError({
        code: 'destroy_partial_failure',
        message: `Destroy completed with ${result.failures.length} failure(s).`,
        details: {
          worker: workerName,
          deleted: result.deleted,
          skipped: result.skipped,
          failures: result.failures,
        },
      });
    }
  });
