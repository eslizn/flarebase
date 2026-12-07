import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

import { cloudflareAnalytics } from '../../lib/cloudflare/analytics.js';

const { URL, Response, Headers, console } = globalThis;

afterEach(() => vi.restoreAllMocks());

const accountId = 'a'.repeat(32);
const apiToken = 'synthetic-analytics-credential';
const entry = {
  method: 'GET', path: '/api/db/tables/articles', status: 502, duration: 12, timestamp: 123,
  userId: 'principal', error: 'detail', category: 'db', subcategory: 'tables',
  target1: 'articles', target2: 'one', operation: 'read', region: 'HKG',
  requestSize: 3, responseSize: 4, resultCount: 5,
};
const query = {
  range: '6h', metric: 'timeSeries', category: "team's", groupBy: 'tenMinute',
  start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T06:00:00.000Z',
};
const event = { timestamp: 123, userId: null, eventName: 'page_view', properties: { path: '/' }, region: 'HKG' };

function actor(onFetch) {
  const calls = [];
  const binding = {
    idFromName(name) { assert.equal(this, binding); assert.equal(name, 'logs:main'); return 1; },
    get(id) {
      assert.equal(this, binding);
      assert.equal(id, 1);
      return {
        async fetch(request) {
          const url = new URL(request.url);
          calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: request.method });
          return onFetch(url, request);
        },
      };
    },
  };
  return { binding, calls };
}

test('capabilities distinguish no sink, engine-write only, and local query/event storage', () => {
  assert.equal(cloudflareAnalytics({}), undefined);
  const dataset = {
    writeDataPoint(point) { assert.equal(this, dataset); points.push(point); },
  };
  const points = [];
  const writeOnly = cloudflareAnalytics({ dataset, accountId: 'not-an-account', apiToken });
  assert.equal(writeOnly.metrics, undefined);
  assert.equal(writeOnly.events, undefined);
  writeOnly.recordLog(entry);
  assert.deepEqual(points, [{
    indexes: ['principal'],
    blobs: ['GET', '/api/db/tables/articles', '502', 'detail', 'db', 'tables', 'articles', 'one', 'read', 'HKG'],
    doubles: [502, 12, 123, 3, 4, 5],
  }]);
  const { binding } = actor(() => Response.json({}));
  const local = cloudflareAnalytics({ logs: binding });
  assert.equal(typeof local.metrics.query, 'function');
  assert.equal(typeof local.events.append, 'function');
});

test('hosted queries use only the authenticated provider boundary and never raw user SQL', async () => {
  const commands = [];
  const analytics = cloudflareAnalytics({
    dataset: { writeDataPoint() {} }, accountId, apiToken,
    fetch: async (url, init) => {
      assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`);
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + apiToken);
      commands.push(init.body);
      if (init.body.includes('MIN(timestamp)')) return Response.json({ data: [{ oldestTs: '2026-01-01T00:00:00Z' }] });
      return Response.json({ data: [{
        ts: '2026-01-01T01:00:00Z', requests: '8', errors: '2', avgLatency: '12', uniqueUsers: 4,
      }] });
    },
  });
  assert.equal(analytics.events, undefined);
  assert.deepEqual((await analytics.metrics.query(query)).timeSeries, [{
    timestamp: Date.parse('2026-01-01T01:00:00Z'), requests: 8, errors: 2, avgLatency: 12, uniqueUsers: 4,
  }]);
  assert.match(commands[0], /INTERVAL '10' MINUTE/);
  assert.ok(commands[0].includes("blob5 = 'team''s'"));
  assert.equal(await analytics.metrics.oldestTimestamp('admin'), Date.parse('2026-01-01T00:00:00Z'));
  assert.ok(commands[1].includes("WHERE blob5 != 'admin'"));
});

test('engine failure falls back to LogsDO while the custom event API always uses LogsDO', async () => {
  const errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
  const { binding, calls } = actor(async (url, request) => {
    if (url.pathname === '/internal/logs/query') return Response.json({ summary: { totalRequests: 7 } });
    if (url.pathname === '/internal/logs/history') return Response.json({ oldestTimestamp: 123 });
    if (url.pathname === '/internal/events/write') {
      assert.deepEqual(await request.json(), { events: [event] });
      return Response.json({ ok: true });
    }
    assert.equal(url.pathname, '/internal/events/query');
    return Response.json({ events: [event], hasMore: false });
  });
  const analytics = cloudflareAnalytics({
    dataset: { writeDataPoint() {} }, logs: binding, accountId, apiToken,
    async fetch() { return new Response('not-safe-to-log', { status: 403 }); },
  });
  assert.deepEqual(await analytics.metrics.query(query), { summary: { totalRequests: 7 } });
  assert.equal(await analytics.metrics.oldestTimestamp('admin'), 123);
  await analytics.events.append([event]);
  const { events } = await analytics.events.query({
    range: '24h', metric: 'list', groupBy: 'hour', limit: '50', event: '/', cursor: 'follow-up&encode', userId: 'a/b',
  });
  assert.deepEqual(events, [event]);
  assert.equal(errors.length, 2);
  for (const error of errors) {
    assert.match(error, /HTTP 403/);
    assert.doesNotMatch(error, /not-safe-to-log|synthetic-analytics-credential/);
  }
  assert.deepEqual(calls, [
    { path: '/internal/logs/query', method: 'GET', query: { ...query, excludeCategory: '' } },
    { path: '/internal/logs/history', method: 'GET', query: { excludeCategory: 'admin' } },
    { path: '/internal/events/write', method: 'POST', query: {} },
    { path: '/internal/events/query', method: 'GET', query: {
      range: '24h', metric: 'list', groupBy: 'hour', limit: '50', event: '/', userId: 'a/b', cursor: 'follow-up&encode',
    } },
  ]);
});

test('LogsDO log queue uses the execution context and rejects failed event appends', async () => {
  const pending = [];
  const { binding, calls } = actor(async (url, request) => {
    if (url.pathname === '/internal/logs/write') {
      assert.deepEqual(await request.json(), { entries: [entry] });
      return new Response(null, { status: 204 });
    }
    assert.deepEqual(await request.json(), { events: [event] });
    return new Response(null, { status: 503 });
  });
  const analytics = cloudflareAnalytics({ logs: binding }, { waitUntil(promise) { pending.push(promise); } });
  analytics.recordLog(entry);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  await assert.rejects(analytics.events.append([event]), /HTTP 503/);
  assert.deepEqual(calls.map(({ path }) => path), ['/internal/logs/write', '/internal/events/write']);
});

test('one request retries its own failed log batch once with unchanged entries', async () => {
  const pending = [];
  const bodies = [];
  const { binding } = actor(async (_url, req) => {
    bodies.push(await req.json());
    return new Response(null, { status: bodies.length === 1 ? 503 : 204 });
  });
  cloudflareAnalytics({ logs: binding }, { waitUntil(p) { pending.push(p); } }).recordLog(entry);
  await Promise.all(pending);
  assert.deepEqual(bodies, [{ entries: [entry] }, { entries: [entry] }]);
});
