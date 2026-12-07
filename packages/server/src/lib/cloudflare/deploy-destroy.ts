import { deleteOwnedTurnstile, r2Management, verifyTurnstileWidget, workerManagement } from '@flarebase/shared';
import type { DeployDeleteResult, CloudflareDeploymentCleanup, DeployResourceIdentity } from './deploy-destroy-types.js';

const accountPattern = /^[a-f0-9]{32}$/i;
const databaseIdPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const vectorIndexPattern = /^[a-z][a-z0-9-]{0,63}$/;
const REQUEST_TIMEOUT_MS = 8_000;

/** Worker-safe management; no subprocess, Node preset or generic provider request is exposed. */
export function cloudflareDeployDestroy(accountId: string, token: string): CloudflareDeploymentCleanup {
  if (!accountPattern.test(accountId) || !token) throw new Error('A Cloudflare account and API token are required.');
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const workers = workerManagement(accountId, token);
  const buckets = r2Management(accountId, token);
  const headers = { Authorization: `Bearer ${token}` };

  function route(type: 'database' | 'kv' | 'vector', id: string): string {
    const pattern = type === 'database' ? databaseIdPattern : type === 'kv' ? accountPattern : vectorIndexPattern;
    if (!pattern.test(id)) throw new Error('Invalid Cloudflare management resource identity.');
    if (type === 'database') return `/d1/database/${id}`;
    if (type === 'kv') return `/storage/kv/namespaces/${id}`;
    return `/vectorize/v2/indexes/${id}`;
  }

  async function verifyStorage(type: 'database' | 'kv', proof: DeployResourceIdentity) {
    const path = route(type, proof.id);
    const response = await fetch(base + path + (type === 'database' ? '?fields=uuid,name' : ''), {
      headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Cloudflare did not verify storage ownership (HTTP ${response.status}).`);
    const body = await response.json() as {
      success?: unknown; result?: { id?: unknown; uuid?: unknown; title?: unknown; name?: unknown };
    } | null;
    const remoteId = type === 'database' ? body?.result?.uuid : body?.result?.id;
    const remoteName = type === 'database' ? body?.result?.name : body?.result?.title;
    if (body?.success !== true || typeof remoteId !== 'string' || remoteId.toLowerCase() !== proof.id.toLowerCase()
      || remoteName !== proof.name) {
      throw new Error('Cloudflare storage identity does not match the deploy manifest.');
    }
  }

  async function deleteVerified(type: 'database' | 'kv' | 'vector', id: string): Promise<DeployDeleteResult> {
    const path = route(type, id);
    try {
      const response = await fetch(base + path, {
        method: 'DELETE', headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // HTTP 404/410 means a verified resource has already disappeared.
      if (response.ok || response.status === 404 || response.status === 410) return { ok: true };
      const body = await response.json().catch(() => ({})) as { errors?: Array<{ message?: string }> };
      const detail = body.errors?.map(error => error.message).filter(Boolean).join(', ');
      return { ok: false, error: detail || `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Network error' };
    }
  }

  return {
    async verifyWorker(proof) { await workers.verify(proof); },
    verifyDatabase: proof => verifyStorage('database', proof),
    verifyKv: proof => verifyStorage('kv', proof),
    async verifyVectorIndex(proof) {
      const response = await fetch(base + route('vector', proof.name), {
        headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Cloudflare did not verify Vectorize ownership (HTTP ${response.status}).`);
      const body = await response.json() as {
        success?: unknown; result?: { name?: unknown; created_on?: unknown; description?: unknown };
      } | null;
      if (body?.success !== true || body.result?.name !== proof.name
        || body.result.created_on !== proof.createdOn || body.result.description !== proof.reservationTag) {
        throw new Error('Vectorize ownership does not match the remote index generation.');
      }
    },
    async verifyBucket(proof) { await buckets.verify(proof, { allowMissing: true }); },
    verifyCaptcha: proof => verifyTurnstileWidget(accountId, token, proof),
    deleteWorker: proof => workers.deleteOwned(proof),
    deleteBucket: (proof, purge) => buckets.deleteOwned(proof, purge),
    deleteCaptcha: proof => deleteOwnedTurnstile(accountId, token, proof),
    deleteVerifiedDatabase: id => deleteVerified('database', id),
    deleteVerifiedKv: id => deleteVerified('kv', id),
    deleteVerifiedVectorIndex: name => deleteVerified('vector', name),
  };
}
