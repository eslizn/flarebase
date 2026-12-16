import {
  sameHostnameSet, type DeployCaptchaWidget, type DeployWorkerSnapshot as WorkerDeploymentSnapshot,
} from './cloudflare/deploy.js';
import { bindCloudflareDeploy } from './bind-cloudflare-deploy.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import chalk from 'chalk';
import { isQuiet } from './cli-context.js';
import type { TurnstileOwnership } from './cloudflare-turnstile-ownership.js';
import {
  resolveCaptchaHostnames, type TurnstileIdentity,
  type CaptchaConfig,
  type FlareBaseConfig,
} from '@flarebase/shared';

export interface TurnstileProvisionResult {
  siteKey: string;
  secretKey: string;
  widgetName?: string;
  hostnames: string[];
  managed: boolean;
  source: 'manual' | 'created' | 'existing';
  /** Present only while an existing widget has a staged old∪new hostname set. */
  managedFinalize?: {
    workerName: string;
    widgetName: string;
    widgetMode: string;
    desiredHostnames: string[];
    stagedHostnames: string[];
  };
  ownership?: TurnstileIdentity;
}


type CaptchaDeployment = ReturnType<typeof bindCloudflareDeploy>['captcha'];

async function readOwnedWidget(captcha: CaptchaDeployment, proof: TurnstileIdentity): Promise<DeployCaptchaWidget> {
  const widget = await captcha.readWidget(proof.siteKey);
  if (widget.siteKey !== proof.siteKey || widget.name !== proof.name || widget.createdOn !== proof.createdOn) {
    throw new Error('The Turnstile widget does not match its recorded site key, name and creation time.');
  }
  return widget;
}

interface LiveWorkerCaptchaVersion {
  versionId: string;
  percentage: number;
  siteKey: string | null;
  hostnames: string[] | null;
}

interface LiveWorkerCaptchaState {
  snapshot: WorkerDeploymentSnapshot;
  versions: LiveWorkerCaptchaVersion[];
}

function normalizeBoundCaptchaHostname(value: string): string | null {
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

function parseBoundCaptchaHostnames(value: string, versionId: string): string[] {
  const hostnames = new Set<string>();
  for (const entry of value.split(',')) {
    const hostname = normalizeBoundCaptchaHostname(entry);
    if (!hostname) {
      throw new Error(
        `Live Worker version '${versionId}' has an invalid CAPTCHA_HOSTNAMES binding.`,
      );
    }
    hostnames.add(hostname);
  }
  const normalized = [...hostnames].sort();
  if (normalized.length === 0 || normalized.length > 10) {
    throw new Error(
      `Live Worker version '${versionId}' has an invalid CAPTCHA_HOSTNAMES binding.`,
    );
  }
  return normalized;
}

function sameWorkerDeploymentSnapshot(
  left: WorkerDeploymentSnapshot,
  right: WorkerDeploymentSnapshot,
): boolean {
  return left.state === right.state
    && left.versions.length === right.versions.length
    && left.versions.every((version, index) => {
      const expected = right.versions[index];
      return expected?.versionId === version.versionId
        && expected.percentage === version.percentage;
    });
}

async function readLiveWorkerCaptchaState(
  captcha: CaptchaDeployment,
  workerName: string,
  snapshot?: WorkerDeploymentSnapshot,
): Promise<LiveWorkerCaptchaState> {
  const resolvedSnapshot = snapshot ?? await captcha.deploymentSnapshot(workerName);
  if (resolvedSnapshot.state !== 'active') {
    return { snapshot: resolvedSnapshot, versions: [] };
  }

  const versions = await Promise.all(resolvedSnapshot.versions.map(async (activeVersion) => {
    const versionId = activeVersion.versionId;
    const { siteKey, hostnameBinding } = await captcha.readVersionBindings(workerName, versionId);
    return {
      ...activeVersion,
      siteKey,
      hostnames: hostnameBinding
        ? parseBoundCaptchaHostnames(hostnameBinding, versionId)
        : null,
    };
  }));

  return { snapshot: resolvedSnapshot, versions };
}

function uniqueLiveCaptchaSiteKey(state: LiveWorkerCaptchaState): string | null {
  const siteKeys = new Set(
    state.versions
      .map((version) => version.siteKey)
      .filter((siteKey): siteKey is string => Boolean(siteKey)),
  );
  if (siteKeys.size > 1) {
    throw new Error(
      'The live Worker deployment serves multiple CAPTCHA site keys. '
      + 'Finish or roll back the gradual deployment before changing CAPTCHA hostnames.',
    );
  }
  return [...siteKeys][0] ?? null;
}

function liveHostnamesForSiteKey(
  state: LiveWorkerCaptchaState,
  siteKey: string,
): string[] | null {
  const matchingVersions = state.versions.filter((version) => version.siteKey === siteKey);
  if (matchingVersions.length === 0) return [];
  if (matchingVersions.some((version) => version.hostnames === null)) return null;
  return Array.from(new Set(
    matchingVersions.flatMap((version) => version.hostnames ?? []),
  )).sort();
}

function workerVersionIsSolelyLive(
  snapshot: WorkerDeploymentSnapshot,
  expectedVersionId: string,
): boolean {
  return snapshot.state === 'active'
    && snapshot.versions.length === 1
    && snapshot.versions[0]?.versionId === expectedVersionId
    && snapshot.versions[0]?.percentage === 100;
}

async function restoreLiveWorkerHostnames(
  captcha: CaptchaDeployment,
  workerName: string,
  proof: TurnstileIdentity,
  snapshot: WorkerDeploymentSnapshot,
  beforeManagedMutation?: () => Promise<void>,
): Promise<'restored' | 'not-live'> {
  const liveState = await readLiveWorkerCaptchaState(captcha, workerName, snapshot);
  const requiredHostnames = liveHostnamesForSiteKey(liveState, proof.siteKey);
  if (requiredHostnames?.length === 0) return 'not-live';
  if (!requiredHostnames) {
    throw new Error(
      'the replacement live Worker version does not expose CAPTCHA_HOSTNAMES for recovery',
    );
  }
  if (requiredHostnames.length > 10) {
    throw new Error(
      'the replacement live Worker versions require more than ten CAPTCHA hostnames',
    );
  }

  const currentWidget = await readOwnedWidget(captcha, proof);
  const validCurrentHostnames = (currentWidget.hostnames ?? [])
    .map((hostname) => normalizeBoundCaptchaHostname(hostname))
    .filter((hostname): hostname is string => Boolean(hostname));
  const preservingCurrent = Array.from(new Set([
    ...validCurrentHostnames,
    ...requiredHostnames,
  ].map((hostname) => hostname.trim().toLowerCase()))).sort();
  // Active Worker bindings are authoritative for production availability. If
  // preserving an unknown actor's staged extras would exceed the provider
  // limit, prefer the complete active set over our own now-aborted transition.
  const recoveryHostnames = preservingCurrent.length <= 10
    ? preservingCurrent
    : requiredHostnames;
  await beforeManagedMutation?.();
  await captcha.setHostnames(currentWidget, recoveryHostnames, 'stage');
  const afterRestore = await captcha.deploymentSnapshot(workerName);
  if (!sameWorkerDeploymentSnapshot(snapshot, afterRestore)) {
    throw new Error('the live Worker deployment changed again while restoring CAPTCHA hostnames');
  }
  return 'restored';
}

export async function finalizeTurnstileProvision(
  result: TurnstileProvisionResult | null,
  accountId: string,
  expectedWorkerVersionId: string | null,
  beforeManagedMutation?: () => Promise<void>,
): Promise<void> {
  const finalize = result?.managedFinalize;
  if (!result?.managed || !finalize) return;
  const proof = result.ownership;
  if (!proof || proof.siteKey !== result.siteKey || proof.name !== finalize.widgetName) {
    throw new Error('Turnstile finalization requires the recorded widget identity.');
  }
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN is required to finalize Turnstile hostnames.');
  const { captcha } = bindCloudflareDeploy({ accountId, apiToken });
  if (!expectedWorkerVersionId) {
    throw new Error(
      'Wrangler did not report the deployed Worker version ID; the safe staged hostname union was left in place.',
    );
  }
  const beforeFinalize = await captcha.deploymentSnapshot(finalize.workerName);
  if (!workerVersionIsSolelyLive(beforeFinalize, expectedWorkerVersionId)) {
    throw new Error(
      'A different or gradual Worker deployment is live; the safe staged Turnstile hostname union was left in place.',
    );
  }
  const beforeFinalizeWidget = await readOwnedWidget(captcha, proof);
  if (
    beforeFinalizeWidget.name !== finalize.widgetName
    || beforeFinalizeWidget.mode !== finalize.widgetMode
    || !sameHostnameSet(beforeFinalizeWidget.hostnames, finalize.stagedHostnames)
  ) {
    throw new Error(
      'The managed Turnstile widget changed after this deploy staged it; '
      + 'the current hostname union was left untouched for the other deploy.',
    );
  }
  // The caller renews the owner-conditional D1 lease after both ownership
  // reads and immediately before the exact hostname PUT. A suspended process
  // must not resume with an expired lease and erase a newer owner's union.
  await beforeManagedMutation?.();
  await captcha.setHostnames(beforeFinalizeWidget, finalize.desiredHostnames, 'finalize');
  let afterFinalize: WorkerDeploymentSnapshot | null = null;
  let ownershipError: unknown;
  try {
    afterFinalize = await captcha.deploymentSnapshot(finalize.workerName);
  } catch (error) {
    ownershipError = error;
  }
  if (afterFinalize && workerVersionIsSolelyLive(afterFinalize, expectedWorkerVersionId)) return;

  // Close the PUT/check race against manual or pre-lease deploy tooling. The
  // replacement Worker's immutable CAPTCHA_HOSTNAMES binding is authoritative:
  // a widget GET here only sees our stale exact PUT and cannot reveal the
  // hostname that the replacement version now needs.
  try {
    if (!afterFinalize) throw ownershipError;
    await restoreLiveWorkerHostnames(
      captcha,
      finalize.workerName,
      proof,
      afterFinalize,
      beforeManagedMutation,
    );
  } catch (restoreError) {
    throw new Error(
      'Worker deployment ownership changed after Turnstile finalization, and restoring '
      + `the staged hostname union also failed: ${(restoreError as Error).message}`,
      { cause: restoreError },
    );
  }
  throw new Error(
    'Worker deployment ownership changed after Turnstile finalization; the active '
    + `Worker CAPTCHA hostname set was restored.${ownershipError ? ` ${(ownershipError as Error).message}` : ''}`,
  );
}

/**
 * Provision Cloudflare Turnstile widget via Management API.
 * If config.captcha === true: auto-create widget, store secret.
 * If config.captcha is CaptchaConfig: use provided keys.
 *
 * @returns { siteKey, secretKey } or null if captcha not configured.
 */
export async function provisionTurnstile(
  captchaConfig: boolean | CaptchaConfig | undefined,
  configJson: Record<string, unknown>,
  ownership?: TurnstileOwnership,
  beforeManagedMutation?: () => Promise<void>,
  manualSecret?: string,
): Promise<TurnstileProvisionResult | null> {
  if (!captchaConfig) return null;

  const hostnames = resolveCaptchaHostnames(configJson as FlareBaseConfig);
  if (hostnames.length === 0 || hostnames.length > 10) {
    throw new Error(
      'CAPTCHA deployment requires 1-10 exact hostnames. Set captcha.hostnames '
      + 'or configure baseUrl/CORS/auth redirect origins before deploying.',
    );
  }

  if (typeof captchaConfig === 'object') {
    if (ownership?.proof?.siteKey === captchaConfig.siteKey) {
      throw new Error('An owned Turnstile widget cannot be reclassified as manual CAPTCHA.');
    }
    const secretKey = captchaConfig.secretKey?.trim()
      || manualSecret?.trim()
      || process.env.TURNSTILE_SECRET?.trim();
    if (!secretKey) {
      throw new Error(
        'Manual CAPTCHA requires TURNSTILE_SECRET in the deployment environment. '
        + 'Inline captcha.secretKey is supported only for local development.',
      );
    }
    if (!isQuiet()) {
      console.log(chalk.green('✓'), 'Captcha: using manual siteKey and runtime secret');
    }
    return {
      siteKey: captchaConfig.siteKey,
      secretKey,
      hostnames,
      managed: false,
      source: 'manual',
    };
  }

  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) throw new Error('Turnstile auto-provisioning credentials are missing.');
  if (!ownership) {
    throw new Error('Managed Turnstile requires the authenticated account and immutable Worker ownership.');
  }
  const { accountId, workerName } = ownership.target;
  const { captcha } = bindCloudflareDeploy({ accountId, apiToken });
  const widgetName = workerName + '-captcha';
  const initialLive = await readLiveWorkerCaptchaState(captcha, workerName);
  const liveSiteKey = uniqueLiveCaptchaSiteKey(initialLive);
  const proof = ownership.proof;
  if (liveSiteKey && liveSiteKey !== proof?.siteKey) {
    throw new Error('The live Worker uses a Turnstile widget without recorded ownership. No widget was changed.');
  }
  const listed = await captcha.listWidgets(widgetName);
  if (listed.some(widget => widget.siteKey !== proof?.siteKey)) {
    throw new Error(`Turnstile widget '${widgetName}' exists without ownership proof. No widget will be adopted or changed.`);
  }

  const verifiedDomains = (widget: DeployCaptchaWidget): string[] => {
    if (!widget.secretKey?.trim() || !Array.isArray(widget.hostnames) || widget.hostnames.length === 0
      || widget.hostnames.length > 10 || widget.hostnames.some(hostname =>
        typeof hostname !== 'string' || !normalizeBoundCaptchaHostname(hostname))) {
      throw new Error('Cloudflare did not return complete, valid Turnstile widget details.');
    }
    return widget.hostnames;
  };

  if (proof) {
    let widget = await readOwnedWidget(captcha, proof);
    const bound = liveHostnamesForSiteKey(initialLive, proof.siteKey) ?? [];
    const union = (domains: string[]) => Array.from(new Set(
      [...domains, ...bound, ...hostnames].map(hostname => hostname.trim().toLowerCase()),
    )).sort();
    const checkLimit = (domains: string[]) => {
      if (domains.length > 10) {
        throw new Error('Turnstile hostname transition would exceed the provider limit of 10. Deploy an intermediate set first.');
      }
    };
    let stagedHostnames = union(verifiedDomains(widget));
    checkLimit(stagedHostnames);
    if (!sameHostnameSet(widget.hostnames, stagedHostnames)) {
      await beforeManagedMutation?.();
      const beforeStage = await captcha.deploymentSnapshot(workerName);
      if (!sameWorkerDeploymentSnapshot(initialLive.snapshot, beforeStage)) {
        throw new Error('The live Worker deployment changed before Turnstile staging; no widget mutation was made. Retry the deploy.');
      }
      widget = await readOwnedWidget(captcha, proof);
      stagedHostnames = union(verifiedDomains(widget));
      checkLimit(stagedHostnames);
      if (!sameHostnameSet(widget.hostnames, stagedHostnames)) {
        await beforeManagedMutation?.();
        await captcha.setHostnames(widget, stagedHostnames, 'stage');
        const afterStage = await captcha.deploymentSnapshot(workerName);
        if (!sameWorkerDeploymentSnapshot(beforeStage, afterStage)) {
          let result: 'restored' | 'not-live';
          try {
            result = await restoreLiveWorkerHostnames(captcha, workerName, proof, afterStage, beforeManagedMutation);
          } catch (error) {
            throw new Error('The live Worker changed during Turnstile staging, and restoring its CAPTCHA hostnames failed.', { cause: error });
          }
          throw new Error('The live Worker deployment changed during Turnstile staging; '
            + (result === 'restored' ? 'the replacement live hostname set was restored and this deploy was aborted.'
              : 'the staged widget is no longer live and this deploy was aborted.'));
        }
      }
    }
    return {
      siteKey: proof.siteKey, secretKey: widget.secretKey!, widgetName, hostnames, managed: true, source: 'existing', ownership: proof,
      ...(!sameHostnameSet(stagedHostnames, hostnames) ? {
        managedFinalize: {
          workerName, widgetName, widgetMode: widget.mode ?? 'managed', desiredHostnames: hostnames, stagedHostnames,
        },
      } : {}),
    };
  }

  await beforeManagedMutation?.();
  const beforeCreate = await captcha.deploymentSnapshot(workerName);
  if (!sameWorkerDeploymentSnapshot(initialLive.snapshot, beforeCreate)) {
    throw new Error('The live Worker deployment changed before Turnstile creation; no widget was created. Retry the deploy.');
  }
  if ((await captcha.listWidgets(widgetName)).length !== 0) {
    throw new Error(`Turnstile widget '${widgetName}' appeared concurrently without ownership proof; nothing was created.`);
  }
  await beforeManagedMutation?.();
  ownership.beginCreation();
  const widget = await captcha.createWidget(widgetName, hostnames);
  // Persist public identity before checking the secret, concurrent writes or the live Worker.
  const created = ownership.recordCreation(widget);
  if (!widget.secretKey?.trim() || !sameHostnameSet(widget.hostnames, hostnames)) {
    throw new Error('Turnstile creation returned an invalid secret or hostname set. Keep the recorded widget and retry.');
  }
  const afterCreate = await captcha.deploymentSnapshot(workerName);
  if (!sameWorkerDeploymentSnapshot(beforeCreate, afterCreate)) {
    await restoreLiveWorkerHostnames(captcha, workerName, created, afterCreate, beforeManagedMutation);
    throw new Error('The live Worker deployment changed during Turnstile creation; this deploy was aborted.');
  }
  if ((await captcha.listWidgets(widgetName)).some(entry => entry.siteKey !== created.siteKey)) {
    throw new Error('A concurrent same-name Turnstile widget appeared. This deploy stopped without deleting either widget.');
  }
  return {
    siteKey: created.siteKey, secretKey: widget.secretKey, widgetName, hostnames, managed: true, source: 'created', ownership: created,
  };
}

export function injectCaptchaSiteKey(
  wranglerPath: string,
  siteKey: string,
  hostnames: string[],
): void {
  if (!existsSync(wranglerPath)) {
    throw new Error(`Cannot inject CAPTCHA runtime config: ${wranglerPath} does not exist.`);
  }
  if (!siteKey.trim() || hostnames.length === 0 || hostnames.length > 10) {
    throw new Error('Cannot inject an empty CAPTCHA site key or hostname allowlist.');
  }

  const originalContent = readFileSync(wranglerPath, 'utf-8');
  const newline = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = originalContent.split(/\r?\n/);
  const firstTable = lines.findIndex((line) => /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/.test(line));
  const topLevelEnd = firstTable < 0 ? lines.length : firstTable;
  if (lines.slice(0, topLevelEnd).some((line) => /^\s*vars(?:\s*=\s*\{|\s*\.)/.test(line))) {
    throw new Error(
      'Cannot inject CAPTCHA vars into a top-level inline/dotted `vars` declaration. '
      + 'Convert it to a standard `[vars]` table and retry.',
    );
  }
  const values = {
    CAPTCHA_SITE_KEY: siteKey,
    CAPTCHA_HOSTNAMES: hostnames.join(','),
  };
  let varsStart = lines.findIndex((line) => /^\s*\[vars\]\s*(?:#.*)?$/.test(line));
  if (varsStart < 0) {
    if (lines.length > 0 && lines.at(-1) !== '') lines.push('');
    varsStart = lines.length;
    lines.push('[vars]');
  }

  let varsEnd = lines.findIndex((line, index) =>
    index > varsStart && /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/.test(line),
  );
  if (varsEnd < 0) varsEnd = lines.length;

  for (const [name, value] of Object.entries(values)) {
    const assignment = `${name} = ${JSON.stringify(value)}`;
    const pattern = new RegExp(`^\\s*${name}\\s*=`);
    const relativeIndex = lines
      .slice(varsStart + 1, varsEnd)
      .findIndex((line) => pattern.test(line));
    if (relativeIndex >= 0) {
      lines[varsStart + 1 + relativeIndex] = assignment;
    } else {
      lines.splice(varsStart + 1, 0, assignment);
      varsEnd += 1;
    }
  }
  writeFileSync(wranglerPath, lines.join(newline), 'utf-8');
  if (!isQuiet()) {
    console.log(chalk.green('✓'), 'Captcha siteKey and exact hostnames injected into wrangler.toml');
  }
}
