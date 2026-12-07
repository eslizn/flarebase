import assert from 'node:assert/strict';
import { test } from 'vitest';
import { cloudflareVector } from '../../lib/cloudflare/vector.js';

const defaults = { dimensions: 2, metric: 'cosine' };
const rawVector = { id: 'found', values: Float32Array.of(1, 2), metadata: { level: 3 }, namespace: 'docs' };
const match = { ...rawVector, score: 0.5 };
const data = { count: 1, matches: [match] };

function createBinding() {
  return {
    async upsert() { return { mutationId: 'write-placeholder' }; },
    async insert() { return { count: 1 }; },
    async query() { return data; },
    async getByIds() { return [rawVector]; },
    async deleteByIds() { return { mutationId: 'delete-placeholder' }; },
    async describe() { return { vectorCount: 4, processedUpToMutation: null }; },
  };
}

test('vector mutations keep chunk order and distinguish async acceptance from confirmed counts', async () => {
  const sizes = [];
  const binding = createBinding();
  binding.upsert = async function (batch) {
    assert.equal(this, binding);
    sizes.push(batch.length);
    return { mutationId: 'accepted-' + sizes.length };
  };
  const port = cloudflareVector(binding, defaults);
  const vectors = Array.from({ length: 42 }, (_, i) => ({ id: String(i), values: [1, 2] }));
  assert.deepEqual(await port.upsert(vectors), { count: 42, mutationId: 'accepted-3' });
  assert.deepEqual(sizes, [20, 20, 2]);
  assert.deepEqual(await port.insert(vectors.slice(0, 4)), { count: 1 });
  assert.deepEqual(await port.deleteByIds(['a', 'b']), { count: 2, mutationId: 'delete-placeholder' });
});

test('vector normalizes typed arrays and keeps the provider receiver for queryById', async () => {
  const binding = createBinding();
  const options = { topK: 2, filter: { level: { $gte: 1 } }, returnMetadata: 'indexed', namespace: 'docs' };
  binding.queryById = async function (id, received) {
    assert.equal(this, binding);
    assert.equal(id, 'found');
    assert.equal(received, options);
    return data;
  };
  const port = cloudflareVector(binding, defaults);
  assert.equal(port.capabilities.queryById, true);
  const expected = { matches: [{ ...match, values: [1, 2] }], count: 1 };
  assert.deepEqual(await port.queryById('found', options), expected);
  assert.deepEqual(await port.query([1, 2], options), expected);
  assert.deepEqual(await port.getByIds(['found']), [{ ...rawVector, values: [1, 2] }]);
  assert.deepEqual(await port.describe(), { vectorCount: 4, ...defaults, processedUpToMutation: null });
});

test('vector omits unavailable optional queries and does not stub a malformed binding', () => {
  const port = cloudflareVector(createBinding(), defaults);
  assert.equal(port.capabilities.queryById, false);
  assert.equal(port.queryById, undefined);
  assert.equal(cloudflareVector(undefined, defaults), undefined);
  assert.throws(() => cloudflareVector({ query() {} }, defaults), /Invalid Cloudflare vector index binding/);
});
