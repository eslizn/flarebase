/**
 * Meta-test: admin.ts DO proxy route count.
 *
 * The sole admin actor proxy is the database Live monitoring probe.
 * New actor routes need conformance coverage and must not bypass the port.
 */
import { readFileSync } from 'fs';
import { describe, it, expect } from 'vitest';

describe('admin.ts DO proxy count', () => {
  const source = readFileSync(
    new URL('../routes/admin.ts', import.meta.url),
    'utf-8',
  );

  // Only the Live probe calls an actor; no native stub may be used here.
  const EXPECTED_ACTOR_FETCH = 1;
  const EXPECTED_STUB_FETCH = 0;
  const EXPECTED_STUB_RETRY = 0;
  const EXPECTED_SHARD_FETCH = 0;
  const EXPECTED_TOTAL = EXPECTED_ACTOR_FETCH + EXPECTED_STUB_FETCH + EXPECTED_STUB_RETRY + EXPECTED_SHARD_FETCH;

  it(`actor.fetch() count = ${EXPECTED_ACTOR_FETCH}`, () => {
    expect((source.match(/actor\.fetch\(/g) || []).length).toBe(EXPECTED_ACTOR_FETCH);
    expect(source).not.toContain('DurableObjectNamespace');
  });

  it(`stub.fetch() count = ${EXPECTED_STUB_FETCH}`, () => {
    const count = (source.match(/stub\.fetch\(/g) || []).length;
    expect(count).toBe(EXPECTED_STUB_FETCH);
  });

  it(`fetchDOWithRetry(stub, ...) count = ${EXPECTED_STUB_RETRY}`, () => {
    const count = (source.match(/fetchDOWithRetry\(stub,/g) || []).length;
    expect(count).toBe(EXPECTED_STUB_RETRY);
  });

  it(`shard.fetch() count = ${EXPECTED_SHARD_FETCH}`, () => {
    const count = (source.match(/shard\.fetch\(/g) || []).length;
    expect(count).toBe(EXPECTED_SHARD_FETCH);
  });

  it(`total DO proxy routes = ${EXPECTED_TOTAL}`, () => {
    const stubCount = (source.match(/stub\.fetch\(/g) || []).length;
    const retryCount = (source.match(/fetchDOWithRetry\(stub,/g) || []).length;
    const shardCount = (source.match(/shard\.fetch\(/g) || []).length;
    const actorCount = (source.match(/actor\.fetch\(/g) || []).length;
    const total = actorCount + stubCount + retryCount + shardCount;
    expect(total).toBe(EXPECTED_TOTAL);
  });
});
