import { isManagedWorkerName, parseWorkerOwnership } from './worker-management.js';

const TURNSTILE_API_TIMEOUT_MS = 10_000;
const MAX_TURNSTILE_API_RESPONSE_BYTES = 256 * 1024;
type TurnstileApiResult<T> = { ok: boolean; status: number; body: T };
export const TURNSTILE_OWNERSHIP_FORMAT = 'lean-core-v1';

export type TurnstileIdentity = { siteKey: string; name: string; createdOn: string; workerId: string };

export function parseTurnstileIdentity(raw: unknown): TurnstileIdentity | null {
  const entry = raw as Partial<TurnstileIdentity> | null;
  if (!entry || typeof entry.siteKey !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(entry.siteKey)
    || typeof entry.name !== 'string' || !entry.name.endsWith('-captcha') || !isManagedWorkerName(entry.name.slice(0, -8))) return null;
  const worker = parseWorkerOwnership({ format: 'lean-core-v1', id: entry.workerId, createdOn: entry.createdOn });
  return worker ? { siteKey: entry.siteKey, name: entry.name, createdOn: worker.createdOn, workerId: worker.id } : null;
}

export function ownedTurnstileIdentity(raw: unknown, worker?: { name: string; id: string }): TurnstileIdentity | null {
  const entry = raw as { type?: unknown; id?: unknown; name?: unknown; source?: unknown; managed?: unknown;
    metadata?: Record<string, unknown> } | null;
  if (!entry || entry.type !== 'turnstile_widget' || entry.managed !== true || entry.source !== 'created'
    || entry.metadata?.turnstileOwnership !== TURNSTILE_OWNERSHIP_FORMAT || entry.metadata.siteKey !== entry.id
    || entry.metadata.legacyOwnershipUnverified === true) return null;
  const result = parseTurnstileIdentity({
    siteKey: entry.id, name: entry.name, createdOn: entry.metadata.turnstileCreatedOn, workerId: entry.metadata.turnstileWorkerId,
  });
  return result && (!worker || (worker.name + '-captcha' === result.name
    && worker.id.toLowerCase() === result.workerId.toLowerCase())) ? result : null;
}

export function matchesTurnstileIdentity(
  expected: TurnstileIdentity, remote: { sitekey?: unknown; name?: unknown; created_on?: unknown } | null | undefined,
): boolean {
  return remote?.sitekey === expected.siteKey && remote.name === expected.name && remote.created_on === expected.createdOn;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (
    Number.isFinite(declaredLength)
    && declaredLength > MAX_TURNSTILE_API_RESPONSE_BYTES
  ) {
    throw new Error('Turnstile Management API response exceeded 256 KiB.');
  }
  if (!response.body) throw new Error('Turnstile Management API returned an empty response.');

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_TURNSTILE_API_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('Turnstile Management API response exceeded 256 KiB.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error('Turnstile Management API returned malformed JSON.');
  }
}

export async function callTurnstileApi<T>(
  url: string,
  init: RequestInit,
): Promise<TurnstileApiResult<T>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TURNSTILE_API_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });
    return {
      ok: response.ok,
      status: response.status,
      body: await readBoundedJson(response) as T,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error('Turnstile Management API request timed out after 10000ms.', { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function widgetUrl(accountId: string, token: string, proof: TurnstileIdentity): string {
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !token || !parseTurnstileIdentity(proof)) {
    throw new Error('Invalid account or ownership record for Turnstile.');
  }
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets/${proof.siteKey}`;
}

function isTurnstileNotFound(
  status: number,
  body: { success?: unknown; errors?: Array<{ code?: unknown }> } | null | undefined,
): boolean {
  return status === 404
    && body?.success === false
    && Array.isArray(body.errors)
    && body.errors.length > 0
    && body.errors.some((e) => Number.isInteger(e?.code));
}

export async function verifyTurnstileWidget(
  accountId: string,
  token: string,
  proof: TurnstileIdentity,
  options?: { allowMissing?: boolean },
): Promise<boolean> {
  const response = await callTurnstileApi<{
    success?: unknown;
    result?: { sitekey?: unknown; name?: unknown; created_on?: unknown };
    errors?: Array<{ code?: unknown }>;
  }>(widgetUrl(accountId, token, proof), { headers: { Authorization: `Bearer ${token}` } });
  if (options?.allowMissing && isTurnstileNotFound(response.status, response.body)) {
    return false;
  }
  if (!response.ok || response.body?.success !== true || !matchesTurnstileIdentity(proof, response.body.result)) {
    throw new Error(`Cloudflare did not confirm the recorded Turnstile widget identity (HTTP ${response.status}).`);
  }
  return true;
}

export async function deleteOwnedTurnstile(accountId: string, token: string, proof: TurnstileIdentity): Promise<void> {
  if (!(await verifyTurnstileWidget(accountId, token, proof, { allowMissing: true }))) return;
  const response = await callTurnstileApi<{ success?: unknown }>(widgetUrl(accountId, token, proof), {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok || response.body?.success !== true) {
    throw new Error(`Cloudflare did not confirm Turnstile deletion (HTTP ${response.status}).`);
  }
}
