import { callTurnstileApi, deleteOwnedTurnstile, verifyTurnstileWidget } from '@flarebase/shared';
import type { DeployCaptchaWidget, CloudflareDeployment, DeployWorkerSnapshot } from './deploy-types.js';

interface ProviderWidget {
  name: string;
  sitekey: string;
  secret?: string;
  domains?: string[];
  mode?: string;
  created_on?: string;
}

interface WorkerDeployment {
  versions?: Array<{ version_id?: unknown; percentage?: unknown }>;
}

export function sameHostnameSet(left: string[] | undefined, right: string[]): boolean {
  const normalize = (values: string[]) => Array.from(new Set(
    values.map((hostname) => hostname.trim().toLowerCase()),
  )).sort();
  if (!Array.isArray(left) || left.some(value => typeof value !== 'string')) return false;
  const normalized = normalize(left);
  const expected = normalize(right);
  return normalized.length === expected.length
    && normalized.every((hostname, index) => hostname === expected[index]);
}

async function listWidgets(
  accountId: string,
  apiToken: string,
  baseWidgetName: string,
): Promise<ProviderWidget[]> {
  const widgets = new Map<string, ProviderWidget>();
  const perPage = 1000;
  for (let page = 1; page <= 100; page += 1) {
    const query = new URLSearchParams({
      filter: `name:${baseWidgetName}`,
      order: 'created_on',
      direction: 'desc',
      page: String(page),
      per_page: String(perPage),
    });
    const response = await callTurnstileApi<{
      result?: ProviderWidget[];
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result_info?: {
        page?: number;
        per_page?: number;
        total_count?: number;
      };
    }>(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets?${query}`,
      { headers: { Authorization: `Bearer ${apiToken}` } },
    );
    if (!response.ok || response.body.success !== true) {
      const detail = response.body.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join(', ') || `HTTP ${response.status}`;
      throw new Error(`Turnstile widget list failed: ${detail}`);
    }
    if (!Array.isArray(response.body.result) || response.body.result.some(widget =>
      !widget || typeof widget.name !== 'string' || typeof widget.sitekey !== 'string')) {
      throw new Error('Cloudflare did not return a valid Turnstile widget list.');
    }
    for (const widget of response.body.result) {
      if (widget.name.toLowerCase() === baseWidgetName) widgets.set(widget.sitekey, widget);
    }

    const info = response.body.result_info;
    if (!info) {
      if (response.body.result.length < perPage) break;
      throw new Error('Cloudflare omitted pagination for a full Turnstile widget list.');
    }
    const currentPage = info.page ?? page;
    const currentPerPage = info.per_page ?? perPage;
    if (currentPage !== page || !Number.isSafeInteger(currentPerPage) || currentPerPage < 1 || currentPerPage > perPage
      || !Number.isSafeInteger(info.total_count) || Number(info.total_count) < 0) {
      throw new Error('Cloudflare returned invalid Turnstile widget pagination.');
    }
    if (page * currentPerPage >= Number(info.total_count)) break;
    if (page === 100) {
      throw new Error('Turnstile widget list exceeded 100 paginated API responses.');
    }
  }
  return [...widgets.values()];
}

async function readWidget(
  accountId: string,
  apiToken: string,
  siteKey: string,
): Promise<ProviderWidget> {
  const detailResponse = await callTurnstileApi<{
    success?: boolean;
    result?: ProviderWidget;
    errors?: Array<{ message?: string }>;
  }>(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets/${encodeURIComponent(siteKey)}`,
    { headers: { Authorization: `Bearer ${apiToken}` } },
  );
  if (
    !detailResponse.ok
    || detailResponse.body.success !== true
    || !detailResponse.body.result
    || detailResponse.body.result.sitekey !== siteKey
  ) {
    const detail = detailResponse.body.errors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join(', ') || `HTTP ${detailResponse.status}`;
    throw new Error(`Turnstile widget details failed: ${detail}`);
  }
  return detailResponse.body.result;
}

async function readWorkerDeploymentSnapshot(
  accountId: string,
  apiToken: string,
  workerName: string,
): Promise<DeployWorkerSnapshot> {
  const encodedWorkerName = encodeURIComponent(workerName);
  const deploymentsResponse = await callTurnstileApi<{
    success?: boolean;
    result?: { deployments?: WorkerDeployment[] };
    errors?: Array<{ code?: number; message?: string }>;
  }>(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${encodedWorkerName}/deployments`,
    { headers: { Authorization: `Bearer ${apiToken}` } },
  );
  const deployments = deploymentsResponse.body.result?.deployments;
  if (!deploymentsResponse.ok || deploymentsResponse.body.success !== true || !deployments) {
    const workerAbsent = deploymentsResponse.status === 404
      && deploymentsResponse.body.errors?.some((error) =>
        error.code === 10090
        || error.code === 10092
        || /Worker.*(?:not found|does not exist)/i.test(error.message ?? ''),
      );
    if (workerAbsent) return { state: 'absent', versions: [] };
    const detail = deploymentsResponse.body.errors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join(', ') || `HTTP ${deploymentsResponse.status}`;
    throw new Error(`Live Worker deployment lookup failed during Turnstile staging: ${detail}`);
  }
  // A Worker script may exist before its first deployment. Under the remote
  // lease this is the same safe ownership state as a brand-new Worker.
  const deployment = deployments[0];
  if (!deployment) return { state: 'no-deployment', versions: [] };
  const activeVersions = (deployment.versions ?? [])
    .filter((version) => Number(version.percentage) > 0)
    .map((version) => ({
      versionId: version.version_id,
      percentage: Number(version.percentage),
    }))
    .filter((version): version is { versionId: string; percentage: number } =>
      typeof version.versionId === 'string'
      && version.versionId.length > 0
      && Number.isFinite(version.percentage),
    )
    .sort((left, right) => left.versionId.localeCompare(right.versionId));
  if (activeVersions.length === 0) {
    throw new Error('The live Worker deployment has no active version.');
  }

  return { state: 'active', versions: activeVersions };
}

async function updateManagedTurnstileHostnames(
  accountId: string,
  apiToken: string,
  widget: DeployCaptchaWidget,
  hostnames: string[],
  phase: 'stage' | 'finalize',
): Promise<void> {
  const mode = widget.mode;
  if (!['managed', 'invisible', 'non-interactive'].includes(mode ?? '')) {
    throw new Error('Cloudflare returned an invalid Turnstile widget mode.');
  }
  const response = await callTurnstileApi<{
    success?: boolean;
    result?: ProviderWidget;
    errors?: Array<{ message?: string }>;
  }>(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets/${encodeURIComponent(widget.siteKey)}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: widget.name, domains: hostnames, mode }),
    },
  );
  if (
    !response.ok
    || response.body.success !== true
    || !response.body.result
    || response.body.result.sitekey !== widget.siteKey
    || response.body.result.name !== widget.name
    || !sameHostnameSet(response.body.result.domains, hostnames)
  ) {
    const detail = response.body.errors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join(', ') || `HTTP ${response.status}`;
    throw new Error(`Turnstile hostname ${phase} failed: ${detail}`);
  }
}

async function readVersionBindings(accountId: string, apiToken: string, workerName: string, versionId: string) {
  const encodedWorkerName = encodeURIComponent(workerName);
  const response = await callTurnstileApi<{
    success?: boolean;
    result?: {
      resources?: {
        bindings?: Array<{ name?: unknown; type?: unknown; text?: unknown }>;
      };
    };
    errors?: Array<{ message?: string }>;
  }>(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${encodedWorkerName}/versions/${encodeURIComponent(versionId)}`,
    { headers: { Authorization: `Bearer ${apiToken}` } },
  );
  if (!response.ok || response.body.success !== true || !response.body.result) {
    const detail = response.body.errors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join(', ') || `HTTP ${response.status}`;
    throw new Error(`Live Worker version details failed during Turnstile staging: ${detail}`);
  }
  const bindings = response.body.result.resources?.bindings ?? [];
  const siteKeys = new Set<string>();
  const hostnameBindings = new Set<string>();
  for (const binding of bindings) {
    if (binding.type !== 'plain_text' || typeof binding.text !== 'string') continue;
    if (binding.name === 'CAPTCHA_SITE_KEY' && binding.text.trim()) {
      siteKeys.add(binding.text.trim());
    }
    if (binding.name === 'CAPTCHA_HOSTNAMES' && binding.text.trim()) {
      hostnameBindings.add(binding.text.trim());
    }
  }
  if (siteKeys.size > 1 || hostnameBindings.size > 1) {
    throw new Error(
      `Live Worker version '${versionId}' has conflicting CAPTCHA runtime bindings.`,
    );
  }
  const hostnameBinding = [...hostnameBindings][0];
  return { siteKey: [...siteKeys][0] ?? null, hostnameBinding };
}

function mapWidget(raw: ProviderWidget): DeployCaptchaWidget {
  return {
    name: raw.name,
    siteKey: raw.sitekey,
    secretKey: raw.secret,
    hostnames: raw.domains,
    mode: raw.mode,
    createdOn: raw.created_on,
  };
}

async function createWidget(accountId: string, apiToken: string, widgetName: string, hostnames: string[]) {
  const create = await callTurnstileApi<{ success?: boolean; result?: ProviderWidget }>(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: widgetName, domains: hostnames, mode: 'managed' }),
    },
  );
  if (!create.ok || create.body?.success !== true || !create.body.result) {
    throw new Error(`Turnstile widget creation could not be confirmed (HTTP ${create.status}). Keep its pending record.`);
  }
  return mapWidget(create.body.result);
}

export function cloudflareCaptchaDeployment(accountId: string, token: () => string): CloudflareDeployment['captcha'] {
  return {
    listWidgets: async name => (await listWidgets(accountId, token(), name)).map(({ name, sitekey }) => ({ name, siteKey: sitekey })),
    readWidget: async siteKey => mapWidget(await readWidget(accountId, token(), siteKey)),
    createWidget: async (name, hostnames) => createWidget(accountId, token(), name, hostnames),
    setHostnames: async (widget, hostnames, phase) => updateManagedTurnstileHostnames(accountId, token(), widget, hostnames, phase),
    deploymentSnapshot: async workerName => readWorkerDeploymentSnapshot(accountId, token(), workerName),
    readVersionBindings: async (workerName, versionId) => readVersionBindings(accountId, token(), workerName, versionId),
    verify: async (proof, options) => verifyTurnstileWidget(accountId, token(), proof, options),
    deleteOwned: async proof => deleteOwnedTurnstile(accountId, token(), proof),
  };
}
