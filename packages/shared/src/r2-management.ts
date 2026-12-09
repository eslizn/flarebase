const accountPattern = /^[a-f0-9]{32}$/i;
const bucketPattern = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const jurisdictions = ['default', 'eu', 'us', 'fedramp', 'fedramp-high'] as const;
export type R2Jurisdiction = typeof jurisdictions[number];
export type R2BucketTarget = { name: string; jurisdiction: R2Jurisdiction };
export type R2BucketGeneration = R2BucketTarget & { creationDate: string };

export function isR2BucketName(value: unknown): value is string {
  return typeof value === 'string' && bucketPattern.test(value);
}

export function isR2Jurisdiction(value: unknown): value is R2Jurisdiction {
  return typeof value === 'string' && jurisdictions.includes(value as R2Jurisdiction);
}

export function isR2CreationDate(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

type ApiResult = { success?: unknown; result?: unknown; errors?: Array<{ code?: unknown }> } | null;
class R2RequestError extends Error {
  constructor(readonly status: number, readonly codes: unknown[]) {
    super(`Cloudflare did not confirm the R2 operation (HTTP ${status}).`);
  }
  hasCode(code: number): boolean {
    return this.codes.includes(code);
  }
}

export function r2Management(accountId: string, token: string) {
  if (!accountPattern.test(accountId) || !token) throw new Error('A Cloudflare account and API token are required for R2.');
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId.toLowerCase()}/r2/buckets`;
  const request = async (target: R2BucketTarget, method: 'GET' | 'POST' | 'DELETE', options?: {
    createBucket?: boolean;
    suffix?: string;
    purge?: boolean;
    body?: object;
  }): Promise<unknown> => {
    if (!isR2BucketName(target.name) || !isR2Jurisdiction(target.jurisdiction)) throw new Error('Invalid R2 bucket target.');
    const url = options?.createBucket ? base : `${base}/${target.name}${options?.suffix ?? ''}`;
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'cf-r2-jurisdiction': target.jurisdiction,
        ...(options?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options?.purge ? { 'cf-r2-data-catalog-check': 'true' } : {}),
      },
      ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (method === 'DELETE' && response.status === 204) return null;
    const envelope = await response.json().catch(() => null) as ApiResult;
    if (!response.ok || envelope?.success !== true) {
      throw new R2RequestError(response.status, Array.isArray(envelope?.errors) ? envelope.errors.map(e => e?.code) : []);
    }
    return envelope.result;
  };

  const readIdentity = (target: R2BucketTarget, body: unknown): R2BucketGeneration => {
    const details = body as { name?: unknown; jurisdiction?: unknown; creation_date?: unknown } | null;
    if (details?.name !== target.name || (details?.jurisdiction ?? 'default') !== target.jurisdiction
      || !isR2CreationDate(details.creation_date)) {
      throw new Error('Cloudflare did not confirm the R2 bucket name, jurisdiction and creation time.');
    }
    return { ...target, creationDate: details.creation_date };
  };

  const lookup = async (target: R2BucketTarget): Promise<R2BucketGeneration | null> => {
    try {
      return readIdentity(target, await request(target, 'GET'));
    } catch (error) {
      if (error instanceof R2RequestError && error.status === 404 && error.hasCode(10006)) return null;
      throw error;
    }
  };

  async function verify(proof: R2BucketGeneration, options?: { allowMissing?: boolean }): Promise<boolean> {
    if (!isR2CreationDate(proof.creationDate)) throw new Error('R2 ownership has no valid creation time.');
    const remote = await lookup(proof);
    if (!remote && options?.allowMissing) return false;
    if (remote?.creationDate !== proof.creationDate) {
      throw new Error('R2 ownership does not match the remote bucket generation.');
    }
    return true;
  }

  async function assertNoActiveEmptyJob(proof: R2BucketGeneration): Promise<void> {
    for (const status of ['ENQUEUED', 'RUNNING']) {
      const result = await request(proof, 'GET', {
        suffix: `/jobs?jobType=prefixDelete&status=${status}&maxKeys=1`,
      }) as { jobs?: unknown[]; nextContinuationToken?: unknown } | null;
      if (!Array.isArray(result?.jobs)) throw new Error('Cloudflare did not return the active R2 jobs.');
      if (result.jobs.length !== 0) throw new Error('An R2 object deletion job is already active. Retry destroy after it finishes.');
      if (result.nextContinuationToken) throw new Error('Could not rule out an active R2 deletion job; inspect Cloudflare before retrying.');
    }
  }

  return {
    lookup,
    verify,
    create: async (target: R2BucketTarget): Promise<R2BucketGeneration> => readIdentity(
      target, await request(target, 'POST', { createBucket: true, body: { name: target.name } }),
    ),
    async deleteOwned(proof: R2BucketGeneration, purge = false): Promise<void> {
      if (!await verify(proof, { allowMissing: true })) return;
      try {
        await request(proof, 'DELETE');
        return;
      } catch (error) {
        if (!(error instanceof R2RequestError) || error.status !== 409 || !error.hasCode(10008)) throw error;
        if (!purge) throw new Error('The verified R2 bucket is not empty. Empty it first or explicitly allow the storage purge.', { cause: error });
      }
      await assertNoActiveEmptyJob(proof);
      // Re-check after the read-only job lookups, immediately before scheduling a purge.
      await verify(proof);
      const job = await request(proof, 'POST', {
        suffix: '/jobs', purge: true, body: { jobType: 'prefixDelete', prefix: '' },
      }) as { id?: unknown; jobType?: unknown; prefixDelete?: { prefix?: unknown }; status?: unknown } | null;
      if (job?.jobType !== 'prefixDelete' || job.prefixDelete?.prefix !== ''
        || typeof job.id !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(job.id)) {
        throw new Error('Cloudflare did not confirm the R2 emptying job. Inspect Cloudflare before retrying.');
      }
      if (job.status !== 'COMPLETED') {
        if (job.status === 'ENQUEUED' || job.status === 'RUNNING') {
          throw new Error(`R2 emptying job ${job.id} was started. Retry destroy after it finishes.`);
        }
        throw new Error(`R2 emptying job ${job.id} did not finish successfully. Inspect Cloudflare before retrying.`);
      }
      await verify(proof);
      await request(proof, 'DELETE');
    },
  };
}
