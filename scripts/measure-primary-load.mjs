import assert from 'node:assert/strict';

export const LOAD_DB_BUDGET = 140;
const rounds = 30;
const burstSize = 160;
const burstConcurrency = 24;
const base = '/api/db/tables/load_notes';

function round(value) {
  return Math.round(value * 10) / 10;
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (fraction) => round(sorted[Math.ceil(sorted.length * fraction) - 1]);
  return { count: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

export async function measurePrimaryLoad({ request, json, user, session }) {
  const { accessToken: token, user: { id: owner } } = session;
  const row = (id, value = 'initial') => ({ id, owner, value });
  const anchor = row('stable-read');
  const warmup = await json(200, base + '/batch', {
    inserts: [anchor, ...Array.from({ length: rounds }, (_, i) => [row(`update-${i}`), row(`delete-${i}`)]).flat()],
  }, token);
  assert.equal(warmup.inserted.length, 1 + 2 * rounds);

  const samples = { signIn: [], read: [], insert: [], mixedBatch: [] };
  const normalStatuses = {};
  async function measure(name, status, path, body, bearer) {
    const begin = performance.now();
    const response = await request(path, body, bearer);
    normalStatuses[response.status] = (normalStatuses[response.status] ?? 0) + 1;
    assert.equal(response.status, status, `normal-load ${name} HTTP status`);
    const data = await response.json();
    samples[name].push(performance.now() - begin);
    return data;
  }

  const started = performance.now();
  for (let i = 0; i < rounds; i++) {
    const added = row(`single-${i}`, 'created');
    const [signedIn, read, inserted, batch] = await Promise.all([
      measure('signIn', 200, '/api/auth/signin', user),
      measure('read', 200, `${base}/${anchor.id}`, undefined, token),
      measure('insert', 201, base, added, token),
      measure('mixedBatch', 200, base + '/batch', {
        inserts: [row(`batch-a-${i}`), row(`batch-b-${i}`)],
        updates: [{ id: `update-${i}`, data: { value: 'updated' } }],
        deletes: [`delete-${i}`],
      }, token),
    ]);
    assert.equal(signedIn.user.id, owner);
    assert.equal(typeof signedIn.accessToken, 'string');
    assert.deepEqual({ id: read.id, owner: read.owner, value: read.value }, anchor);
    assert.equal(inserted.id, added.id);
    assert.deepEqual(batch.inserted.map(({ id }) => id), [`batch-a-${i}`, `batch-b-${i}`]);
    assert.equal(batch.updated[0]?.value, 'updated');
    assert.equal(batch.deleted, 1);
  }
  const durationMs = performance.now() - started;
  const total = await json(200, base + '/count', undefined, token);
  assert.equal(total.total, 1 + 4 * rounds);
  assert.equal((await json(200, `${base}/update-${rounds - 1}`, undefined, token)).value, 'updated');
  assert.equal((await request(`${base}/delete-${rounds - 1}`, undefined, token)).status, 404);

  // Deliberately exceed the fixture limiter, not the provider's capacity.
  const overload = { allowed: 0, limited: 0 };
  for (let offset = 0; offset < burstSize; offset += burstConcurrency) {
    await Promise.all(Array.from({ length: Math.min(burstConcurrency, burstSize - offset) }, async () => {
      const response = await request(`${base}/${anchor.id}`, undefined, token);
      const data = await response.json();
      if (response.status === 200) {
        assert.equal(data.id, anchor.id);
        overload.allowed++;
      } else {
        assert.equal(response.status, 429);
        assert.equal(data.code, 429);
        assert.equal(data.group, 'db');
        assert(Number(response.headers.get('Retry-After')) > 0);
        overload.limited++;
      }
    }));
  }
  assert(overload.allowed > 0 && overload.limited > 0, 'fixture must exhibit successful and throttled reads');
  assert.equal(overload.allowed + overload.limited, burstSize);
  const requests = rounds * Object.keys(samples).length;
  console.log(JSON.stringify({
    scenario: 'local-primary-d1-mixed-auth-read-write-batch',
    rounds, concurrency: Object.keys(samples).length, requests, normalStatuses,
    durationMs: round(durationMs), requestsPerSecond: round(requests * 1000 / durationMs),
    timings: Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, summarize(values)])),
    committedRows: total.total,
    overload: { dbBudget: LOAD_DB_BUDGET, requests: burstSize, concurrency: burstConcurrency, ...overload },
  }));
}
