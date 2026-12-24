const accountIdPattern = /^[a-f0-9]{32}$/i;
const workerIdPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const workerNamePattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
export const WORKER_OWNERSHIP_FORMAT = 'lean-core-v1';

export type WorkerIdentity = { name: string; id: string; createdOn: string };
export type WorkerOwnership = Omit<WorkerIdentity, 'name'> & { format: typeof WORKER_OWNERSHIP_FORMAT };
type RemoteWorker = WorkerIdentity & { deployed: boolean; tags: string[] };

export function isManagedWorkerName(value: unknown): value is string {
  return typeof value === 'string' && workerNamePattern.test(value);
}

function isWorkerId(value: unknown): value is string {
  return typeof value === 'string' && workerIdPattern.test(value);
}

function isWorkerTimestamp(value: unknown): value is string {
  return typeof value === 'string' && timestampPattern.test(value) && Number.isFinite(Date.parse(value));
}

export function parseWorkerOwnership(value: unknown): WorkerOwnership | null {
  const raw = value as Partial<WorkerOwnership> | null;
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 3
    || raw.format !== WORKER_OWNERSHIP_FORMAT || !isWorkerId(raw.id) || !isWorkerTimestamp(raw.createdOn)) return null;
  return { format: WORKER_OWNERSHIP_FORMAT, id: raw.id, createdOn: raw.createdOn };
}

const workerMissing = Symbol('worker-missing');
const WORKER_NOT_FOUND_CODES = new Set([10007, 10090]);
type Envelope = { success?: unknown; result?: unknown; errors?: Array<{ code?: unknown }> } | null;
export function workerManagement(accountId: string, token: string) {
  if (!accountIdPattern.test(accountId) || !token) throw new Error('A Cloudflare account and API token are required for Worker management.');
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId.toLowerCase()}/workers/workers`;
  const request = async (method: 'GET' | 'POST' | 'DELETE', locator?: string, body?: object): Promise<unknown> => {
    if (locator !== undefined && !isWorkerId(locator) && !isManagedWorkerName(locator)) throw new Error('Invalid Worker locator.');
    const response = await fetch(locator ? `${base}/${locator}` : base, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
    const envelope = await response.json().catch(() => null) as Envelope;
    if (method === 'GET' && response.status === 404 && envelope?.success === false
      && Array.isArray(envelope.errors)
      && envelope.errors.some(error => typeof error?.code === 'number' && WORKER_NOT_FOUND_CODES.has(error.code))) {
      return workerMissing;
    }
    if (!response.ok || envelope?.success !== true) {
      throw new Error(`Cloudflare did not confirm the Worker ${method} operation (HTTP ${response.status}).`);
    }
    return envelope.result;
  };

  const parseRemote = (result: unknown): RemoteWorker => {
    const raw = result as { id?: unknown; name?: unknown; created_on?: unknown; deployed_on?: unknown; tags?: unknown } | null;
    if (!isWorkerId(raw?.id) || !isManagedWorkerName(raw?.name) || !isWorkerTimestamp(raw?.created_on)
      || (raw.deployed_on != null && !isWorkerTimestamp(raw.deployed_on))
      || !Array.isArray(raw.tags) || !raw.tags.every(tag => typeof tag === 'string')) {
      throw new Error('Cloudflare did not report a valid immutable Worker identity.');
    }
    return { name: raw.name, id: raw.id, createdOn: raw.created_on, deployed: raw.deployed_on != null, tags: raw.tags };
  };

  const lookup = async (locator: string): Promise<RemoteWorker | null> => {
    const result = await request('GET', locator);
    return result === workerMissing ? null : parseRemote(result);
  };

  async function verify(expected: WorkerIdentity, options?: { allowMissing?: boolean }): Promise<RemoteWorker | null> {
    if (!isManagedWorkerName(expected.name) || !isWorkerId(expected.id) || !isWorkerTimestamp(expected.createdOn)) {
      throw new Error('Worker ownership has no valid immutable ID and creation time.');
    }
    const actual = await lookup(expected.name);
    if (!actual && options?.allowMissing) {
      const byId = await lookup(expected.id);
      if (!byId) return null;
    }
    if (!actual || actual.name !== expected.name || actual.id.toLowerCase() !== expected.id.toLowerCase()
      || actual.createdOn !== expected.createdOn) {
      throw new Error('Worker ownership does not match the remote immutable ID, name and creation time.');
    }
    return actual;
  }

  return {
    lookup,
    verify,
    async create(name: string, tag: string): Promise<RemoteWorker> {
      if (!isManagedWorkerName(name) || !/^flarebase-lean-core-[a-f0-9]{32}$/.test(tag)) throw new Error('Invalid Worker reservation.');
      const created = parseRemote(await request('POST', undefined, { name, tags: [tag] }));
      if (created.name !== name || !created.tags.includes(tag) || created.deployed) {
        throw new Error('Cloudflare did not confirm a new Worker with this reservation tag.');
      }
      return created;
    },
    async deleteOwned(expected: WorkerIdentity): Promise<void> {
      if (!await verify(expected, { allowMissing: true })) return;
      // Use the immutable ID, not a name, and do not force-delete through external references.
      await request('DELETE', expected.id);
    },
  };
}
