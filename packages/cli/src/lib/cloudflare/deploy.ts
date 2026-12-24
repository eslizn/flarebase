import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { r2Management, workerManagement } from '@flarebase/shared';
import type { DeployBundle, WranglerNamedResource, DeployOutput, CloudflareDeployment, DeployVectorIndex, DeployVectorProof } from './deploy-types.js';
import { cloudflareCaptchaDeployment } from './deploy-captcha.js';
import { cloudflareCaptchaLease } from './deploy-captcha-lease.js';

export type { DeployCaptchaWidget, DeployLease, DeployWorkerSnapshot } from './deploy-types.js';
export { sameHostnameSet } from './deploy-captcha.js';

const ACCOUNT_ID = /^[a-f0-9]{32}$/i;
const ANSI_ESCAPE_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, 'g');
const DEPLOY_SUBPROCESS_TIMEOUT_MS = 10 * 60 * 1_000;
const DEPLOY_SUBPROCESS_FORCE_KILL_DELAY_MS = 5_000;
const WRANGLER_RESOURCE_COMMAND_TIMEOUT_MS = 30_000;

async function fetchPublishedWorkerScript(
  accountId: string,
  workerName: string,
  apiToken: string,
  request: typeof fetch = fetch,
): Promise<{ id?: unknown; migration_tag?: unknown }> {
  if (!ACCOUNT_ID.test(accountId) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName) || !apiToken) {
    throw new Error('A verified Worker identity is required to read its migration tag.');
  }
  const response = await request(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts`, {
    headers: { Authorization: `Bearer ${apiToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const envelope = await response.json() as { success?: boolean; result?: unknown } | null;
  const scripts = envelope?.result;
  const script: { id?: unknown; migration_tag?: unknown } | undefined =
    response.ok && envelope?.success === true && Array.isArray(scripts)
      ? scripts.find(item => item && typeof item === 'object' && item.id === workerName)
      : undefined;
  if (!script) {
    throw new Error('Could not verify the published Worker migration tag; no table storage migration was uploaded.');
  }
  return script;
}

export async function readPublishedWorkerMigrationTag(
  accountId: string,
  workerName: string,
  apiToken: string,
  request: typeof fetch = fetch,
): Promise<string> {
  const script = await fetchPublishedWorkerScript(accountId, workerName, apiToken, request);
  if (typeof script.migration_tag !== 'string' || !script.migration_tag.trim()) {
    throw new Error('Could not verify the published Worker migration tag; no table storage migration was uploaded.');
  }
  return script.migration_tag;
}

/**
 * Verify the exact published Worker exists and return its current migration tag,
 * or `null` when that Worker has no Durable Object migrations yet.
 */
export async function readPublishedWorkerMigrationTagOptional(
  accountId: string,
  workerName: string,
  apiToken: string,
  request: typeof fetch = fetch,
): Promise<string | null> {
  const script = await fetchPublishedWorkerScript(accountId, workerName, apiToken, request);
  return typeof script.migration_tag === 'string' && script.migration_tag.trim()
    ? script.migration_tag
    : null;
}

export function registerDeploySubprocessTimeout(
  child: Pick<ChildProcess, 'kill'>,
  onTimeout: () => void,
  timeoutMs = DEPLOY_SUBPROCESS_TIMEOUT_MS,
): () => void {
  let active = true;
  let forceKillTimer: NodeJS.Timeout | undefined;
  const timeout = setTimeout(() => {
    if (!active) return;
    onTimeout();
    child.kill('SIGTERM');
    forceKillTimer = setTimeout(() => {
      if (active) child.kill('SIGKILL');
    }, DEPLOY_SUBPROCESS_FORCE_KILL_DELAY_MS);
  }, timeoutMs);
  timeout.unref?.();

  return () => {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    if (forceKillTimer) clearTimeout(forceKillTimer);
  };
}

function commandFailureText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const record = error as { message?: unknown; stdout?: unknown; stderr?: unknown };
  return [record.message, record.stdout, record.stderr]
    .map((value) => Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? ''))
    .join('\n');
}

export function parseWranglerJsonOutput(output: string): unknown {
  const trimmed = output.replace(ANSI_ESCAPE_REGEX, '').trim();
  const candidates = [trimmed];
  for (const opening of ['[', '{']) {
    const start = trimmed.indexOf(opening);
    if (start >= 0) candidates.push(trimmed.slice(start));
  }
  const uniqueCandidates = candidates.filter(
    (candidate, index, all) => candidate.length > 0 && all.indexOf(candidate) === index,
  );

  for (const candidate of uniqueCandidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error('Unexpected Wrangler JSON output.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedNonEmptyString(value: unknown, maxLength = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isCloudflareResourceId(value: unknown): value is string {
  return typeof value === 'string' && (
    /^[a-f0-9]{32}$/i.test(value)
    || /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  );
}

export function parseKvNamespaceListOutput(output: string): Array<{ title: string; id: string }> {
  const parsed = parseWranglerJsonOutput(output);
  if (!Array.isArray(parsed) || !parsed.every((item) =>
    isRecord(item)
    && isBoundedNonEmptyString(item.title)
    && typeof item.id === 'string'
    && /^[a-f0-9]{32}$/i.test(item.id)
  )) {
    throw new Error('Unexpected Wrangler KV namespace list shape.');
  }
  return parsed as Array<{ title: string; id: string }>;
}

export function parseD1DatabaseListOutput(output: string): Array<{ name: string; uuid: string }> {
  const parsed = parseWranglerJsonOutput(output);
  if (!Array.isArray(parsed) || !parsed.every((item) =>
    isRecord(item)
    && isBoundedNonEmptyString(item.name)
    && isCloudflareResourceId(item.uuid)
  )) {
    throw new Error('Unexpected Wrangler D1 database list shape.');
  }
  return parsed as Array<{ name: string; uuid: string }>;
}

interface WranglerSecretListEntry {
  name?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseWranglerSecretNames(output: string): Set<string> {
  const parsed = JSON.parse(output) as unknown;
  const entries = Array.isArray(parsed)
    ? parsed
    : isObject(parsed) && Array.isArray(parsed.result)
      ? parsed.result
      : null;

  if (!entries) {
    throw new Error('Unexpected Wrangler secret list format.');
  }

  const names = new Set<string>();
  for (const entry of entries as WranglerSecretListEntry[]) {
    if (typeof entry?.name === 'string') {
      names.add(entry.name);
    }
  }

  return names;
}

export type WranglerResourceRunner = (
  args: string[],
  options: {
    cwd: string;
    accountId?: string;
    stdio: ['ignore' | 'pipe', 'pipe', 'ignore' | 'pipe'];
  },
) => string;

function provisioningFailureDetail(error: unknown): string {
  const lines = commandFailureText(error)
    .replace(ANSI_ESCAPE_REGEX, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set(lines)].join(' | ').slice(0, 500) || 'unknown error';
}

type DeploymentTransport = {
  accountId: string;
  apiToken?: string;
  resourceConfig?: { cwd: string; configPath: string };
  wrangler?: (args: string[]) => { command: string; args: string[] };
  runResource?: WranglerResourceRunner;
  request: (url: string, init: RequestInit, timeoutMs?: number) => Promise<Response>;
};

function isKvId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
}

function readCreatedId(output: string, identifier: RegExp, valid: (value: string) => boolean, error: string): string {
  const ids = [...new Set([...output.matchAll(identifier)].map(match => match[1]))];
  if (ids.length !== 1 || !valid(ids[0])) throw new Error(error);
  return ids[0];
}

/** Node-only deployment adapter. Do not import it from the Worker/browser preset. */
export function cloudflareDeploy(options: DeploymentTransport): CloudflareDeployment {
  const { accountId, resourceConfig } = options;
  if (!ACCOUNT_ID.test(accountId)) throw new Error('Invalid Cloudflare deployment account ID.');
  const token = () => {
    if (!options.apiToken) throw new Error('A Cloudflare API token is required for deployment management.');
    return options.apiToken;
  };

  function wrangler(args: string[]) {
    if (!options.wrangler) throw new Error('Wrangler is not configured for this operation.');
    return options.wrangler(args);
  }

  function runResource(
    args: string[],
    stdio: Parameters<WranglerResourceRunner>[1]['stdio'] = ['ignore', 'pipe', 'pipe'],
    afterConfig: string[] = [],
  ) {
    if (!resourceConfig) throw new Error('A Wrangler config is required for provisioning.');
    const scopedArgs = [...args, '--config', resourceConfig.configPath, ...afterConfig];
    if (options.runResource) {
      return options.runResource(scopedArgs, { cwd: resourceConfig.cwd, accountId, stdio });
    }
    const command = wrangler(scopedArgs);
    return execFileSync(command.command, command.args, {
      cwd: resourceConfig.cwd,
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
      encoding: 'utf-8',
      stdio,
      timeout: WRANGLER_RESOURCE_COMMAND_TIMEOUT_MS,
    });
  }

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const headers = () => ({ Authorization: `Bearer ${token()}` });

  const isCloudflareNotFoundEnvelope = (
    status: number,
    body: { success?: unknown; errors?: Array<{ code?: unknown }> } | null,
  ): boolean => (
    status === 404
    && body?.success === false
    && Array.isArray(body.errors)
    && body.errors.length > 0
    && body.errors.some((e) => Number.isInteger(e?.code))
  );

  const database: WranglerNamedResource = {
    list: () => parseD1DatabaseListOutput(runResource(['wrangler', 'd1', 'list', '--json']))
      .map(({ uuid, name }) => ({ id: uuid, name })),
    create(name) {
      const output = runResource(['wrangler', 'd1', 'create', name, '--no-update-config']);
      const id = readCreatedId(output, /\bdatabase_id\s*=\s*"([^"]+)"/g, isCloudflareResourceId,
        'Wrangler did not report exactly one valid primary DB ID.');
      return { id, name };
    },
    async verifyOwned({ id, name }, verifyOptions) {
      const response = await options.request(`${d1Url(id)}?fields=uuid,name`, { headers: headers(), redirect: 'error' });
      if (!response.ok) {
        if (verifyOptions?.allowMissing && response.status === 404) {
          const errBody = await response.json().catch(() => null) as { success?: unknown; errors?: Array<{ code?: unknown }> } | null;
          if (isCloudflareNotFoundEnvelope(response.status, errBody)) return false;
        }
        throw new Error(`Cannot verify the owned primary DB before destroy (Cloudflare HTTP ${response.status}).`);
      }
      const body = await response.json() as { success?: unknown; result?: { uuid?: unknown; name?: unknown } } | null;
      const actualId = body?.result?.uuid;
      if (body?.success !== true || !isCloudflareResourceId(actualId)
        || actualId.toLowerCase() !== id.toLowerCase() || body.result?.name !== name) {
        throw new Error('Cannot verify the owned primary DB by ID and name. No Cloudflare resources were deleted.');
      }
      return true;
    },
    async deleteVerified(id) {
      const response = await options.request(d1Url(id), { method: 'DELETE', headers: headers(), redirect: 'error' });
      if (!response.ok) throw new Error(`D1 delete failed (${response.status}): ${await response.text()}`);
      const body = await response.json().catch(() => null) as { success?: unknown } | null;
      if (body?.success !== true) {
        throw new Error(`D1 delete did not confirm success for ${id}.`);
      }
    },
  };

  const kv: CloudflareDeployment['kv'] = {
    list() {
      try {
        return parseKvNamespaceListOutput(runResource(['wrangler', 'kv', 'namespace', 'list']))
          .map(({ id, title }) => ({ id, name: title }));
      } catch (error) {
        throw new Error(`Cannot verify the existing KV namespace list: ${provisioningFailureDetail(error)}`, { cause: error });
      }
    },
    create(name) {
      const output = runResource(['wrangler', 'kv', 'namespace', 'create', name, '--no-update-config']);
      const id = readCreatedId(output, /\bid\s*=\s*"([^"]+)"/g, isKvId,
        'Wrangler did not report exactly one valid KV namespace ID.');
      return { id, name };
    },
    async verifyOwned({ id, name }, verifyOptions) {
      const response = await options.request(kvUrl(id), { headers: headers(), redirect: 'error' });
      if (!response.ok) {
        if (verifyOptions?.allowMissing && response.status === 404) {
          const errBody = await response.json().catch(() => null) as { success?: unknown; errors?: Array<{ code?: unknown }> } | null;
          if (isCloudflareNotFoundEnvelope(response.status, errBody)) return false;
        }
        throw new Error(`Cannot verify owned KV before destroy (Cloudflare HTTP ${response.status}).`);
      }
      const body = await response.json() as { success?: unknown; result?: { id?: unknown; title?: unknown } } | null;
      if (body?.success !== true || !isKvId(body.result?.id) || body.result.id.toLowerCase() !== id.toLowerCase()
        || body.result.title !== name) {
        throw new Error('Cannot verify owned KV by ID and title before destroy.');
      }
      return true;
    },
    async deleteVerified(id) {
      const response = await options.request(kvUrl(id), { method: 'DELETE', headers: headers(), redirect: 'error' });
      if (!response.ok || (await response.json() as { success?: unknown } | null)?.success !== true) {
        throw new Error(`Cloudflare did not confirm KV deletion (HTTP ${response.status}).`);
      }
    },
  };

  function d1Url(id: string) {
    return `${endpoint}/d1/database/${encodeURIComponent(id)}`;
  }

  function kvUrl(id: string) {
    if (!isKvId(id)) throw new Error('Invalid KV namespace ID.');
    return `${endpoint}/storage/kv/namespaces/${id}`;
  }

  return {
    database,
    kv,
    vectorIndex: cloudflareVectorIndexDeployment(accountId, token),
    get worker(): CloudflareDeployment['worker'] {
      return {
        ...workerManagement(accountId, token()),
        listSecretNames: () => parseWranglerSecretNames(
          runResource(['wrangler', 'secret', 'list', '--format', 'json'], ['ignore', 'pipe', 'ignore']),
        ),
        async verifyDomain(workerName, hostname) {
          const target = new URL(`${endpoint}/workers/domains`);
          target.searchParams.set('hostname', hostname);
          target.searchParams.set('service', workerName);
          const response = await options.request(target.href, { redirect: 'error', headers: headers() }, 10_000);
          if (!response.ok) return false;
          const body = await response.json() as {
            success?: boolean;
            result?: Array<{ hostname?: string; service?: string; environment?: string; enabled?: boolean }>;
          };
          return body.success === true && Array.isArray(body.result) && body.result.some(domain =>
            domain?.hostname === hostname && domain.service === workerName
            && domain.environment === 'production' && domain.enabled === true);
        },
      };
    },
    get buckets() { return r2Management(accountId, token()); },
    captcha: cloudflareCaptchaDeployment(accountId, token),
    captchaLease: cloudflareCaptchaLease(accountId, token),
    publish(bundle, output) {
      const args = ['wrangler', 'deploy'];
      if (bundle.configPath) args.push('--config', bundle.configPath);
      if (bundle.secretsPath) args.push('--secrets-file', bundle.secretsPath);
      const command = wrangler(args);
      return publishWorker(command, accountId, bundle, output);
    },
  };
}

function publishWorker(
  command: { command: string; args: string[] },
  accountId: string,
  bundle: DeployBundle,
  streams: DeployOutput,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      cwd: bundle.cwd,
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
      stdio: ['inherit', 'pipe', 'pipe'],
    });
    let output = '';
    const stopTimeout = registerDeploySubprocessTimeout(child, () => {
      const message = '\nWrangler deploy exceeded 10 minutes and was terminated.\n';
      output += message;
      streams.stderr(message);
    });
    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      output += text;
      streams.stdout(text);
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      output += text;
      streams.stderr(text);
    });
    child.once('error', error => {
      stopTimeout();
      reject(error);
    });
    child.once('exit', stopTimeout);
    // Wait for the output streams to close before returning; the caller reads a version ID from them.
    child.once('close', code => {
      stopTimeout();
      resolve({ code: code ?? 1, output });
    });
  });
}

function requestUrl(accountId: string, name?: string): string {
  if (!ACCOUNT_ID.test(accountId) || (name !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(name))) {
    throw new Error('Invalid Vectorize account or index name.');
  }
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/vectorize/v2/indexes${name ? '/' + name : ''}`;
}

type IndexDetails = { name?: unknown; created_on?: unknown; description?: unknown; config?: { dimensions?: unknown; metric?: unknown } };
type Envelope = { success?: unknown; result?: IndexDetails | null; errors?: unknown } | null;
async function requestVectorIndex(
  accountId: string, token: string, method: 'GET' | 'POST' | 'DELETE', name?: string, body?: object,
): Promise<IndexDetails | null> {
  const response = await fetch(requestUrl(accountId, name), {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  const envelope = await response.json() as Envelope;
  if (method === 'GET' && response.status === 404 && envelope?.success === false
    && Array.isArray(envelope.errors) && envelope.errors.length > 0) return null;
  if (!response.ok || envelope?.success !== true) {
    throw new Error(`Cloudflare did not confirm Vectorize ${method} (HTTP ${response.status}).`);
  }
  if (method === 'DELETE') return null;
  if (typeof envelope.result?.name !== 'string' || (name !== undefined && envelope.result.name !== name)) {
    throw new Error('Cloudflare did not report the requested Vectorize index identity.');
  }
  return envelope.result;
}

function vectorIndexDetails(result: IndexDetails | null): DeployVectorIndex | null {
  if (!result || typeof result.name !== 'string') return null;
  return {
    name: result.name,
    createdOn: typeof result.created_on === 'string' ? result.created_on : null,
    reservationTag: typeof result.description === 'string' ? result.description : null,
    dimensions: typeof result.config?.dimensions === 'number' ? result.config.dimensions : null,
    metric: typeof result.config?.metric === 'string' ? result.config.metric : null,
  };
}

function cloudflareVectorIndexDeployment(
  accountId: string, token: () => string,
): CloudflareDeployment['vectorIndex'] {
  async function lookup(name: string) {
    return vectorIndexDetails(await requestVectorIndex(accountId, token(), 'GET', name));
  }

  async function verify(proof: DeployVectorProof, verifyOptions?: { allowMissing?: boolean }): Promise<boolean> {
    const index = await lookup(proof.name);
    if (!index && verifyOptions?.allowMissing) return false;
    if (!index || index.name !== proof.name || index.createdOn !== proof.createdOn || index.reservationTag !== proof.reservationTag) {
      throw new Error('Vectorize ownership does not match the remote index generation.');
    }
    return true;
  }

  return {
    lookup,
    verify,
    async create({ name, reservationTag, dimensions, metric }) {
      return vectorIndexDetails(await requestVectorIndex(accountId, token(), 'POST', undefined, {
        name, description: reservationTag, config: { dimensions, metric },
      }));
    },
    async deleteOwned(proof) {
      if (!(await verify(proof, { allowMissing: true }))) return;
      await requestVectorIndex(accountId, token(), 'DELETE', proof.name);
    },
  };
}
