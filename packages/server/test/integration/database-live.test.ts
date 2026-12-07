import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';


const BASE = 'http://localhost';
const SK = 'test-service-key-for-admin';

type JsonRecord = Record<string, unknown>;

interface Session {
  accessToken: string;
  refreshToken: string;
  user: { id: string };
}

let wsCounter = 0;

function uid(): string {
  return crypto.randomUUID().slice(0, 8);
}

function nextIp(): string {
  const value = wsCounter++;
  return `10.44.${Math.floor(value / 256) % 256}.${value % 256}`;
}

async function readJson<T = JsonRecord>(res: Response): Promise<T> {
  return await res.json() as T;
}

async function createSession(prefix = 'database-live'): Promise<Session> {
  const res = await (globalThis as any).SELF.fetch(`${BASE}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `${prefix}-${uid()}@test.com`,
      password: 'Realtime1234!',
    }),
  });

  expect(res.status).toBe(201);
  return await readJson<Session>(res);
}

async function api(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; data: JsonRecord | JsonRecord[] | null }> {
  const res = await (globalThis as any).SELF.fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  return {
    status: res.status,
    data: text ? JSON.parse(text) as JsonRecord | JsonRecord[] : null,
  };
}

async function createRecord(table: string, body: JsonRecord): Promise<JsonRecord> {
  const { status, data } = await api(
    'POST',
    `/api/db/tables/${table}`,
    body,
    { 'X-FlareBase-Service-Key': SK },
  );
  expect(status).toBe(201);
  expect(data && !Array.isArray(data)).toBe(true);
  return data as JsonRecord;
}

async function batchInsertRecords(table: string, inserts: JsonRecord[]): Promise<JsonRecord[]> {
  const { status, data } = await api(
    'POST',
    `/api/db/tables/${table}/batch`,
    { inserts },
    { 'X-FlareBase-Service-Key': SK },
  );
  expect(status).toBe(200);
  expect(data && !Array.isArray(data)).toBe(true);
  return (((data as JsonRecord).inserted ?? []) as JsonRecord[]);
}

async function upgradeDatabaseLive(
  query: Record<string, string>,
  ip = nextIp(),
): Promise<WebSocket> {
  const params = new URLSearchParams(query);
  const res = await (globalThis as any).SELF.fetch(
    `${BASE}/api/db/subscribe?${params.toString()}`,
    { headers: { Upgrade: 'websocket', 'X-Forwarded-For': ip, 'X-Live-Test-Read': 'owner' } },
  );
  expect(res.status).toBe(101);
  const ws = (res as any).webSocket as WebSocket | undefined;
  expect(ws).toBeTruthy();
  ws!.accept();
  return ws!;
}

function sendJson(ws: WebSocket, payload: JsonRecord): void {
  ws.send(JSON.stringify(payload));
}

function waitForMessage<T extends JsonRecord = JsonRecord>(
  ws: WebSocket,
  type: string,
  timeout = 3_000,
  predicate?: (msg: T) => boolean,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout waiting for "${type}"`));
    }, timeout);

    const onMessage = (event: MessageEvent) => {
      let msg: T;
      try {
        msg = JSON.parse(event.data as string) as T;
      } catch {
        return;
      }

      if (msg.type !== type) return;
      if (predicate && !predicate(msg)) return;

      cleanup();
      resolve(msg);
    };

    const onClose = () => {
      cleanup();
      reject(new Error(`WebSocket closed while waiting for "${type}"`));
    };

    const onError = () => {
      cleanup();
      reject(new Error(`WebSocket errored while waiting for "${type}"`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onError);
    };

    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
  });
}

function collectMessages<T extends JsonRecord = JsonRecord>(
  ws: WebSocket,
  type: string,
  durationMs = 1_000,
): Promise<T[]> {
  return new Promise((resolve) => {
    const messages: T[] = [];

    const onMessage = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(event.data as string) as T;
        if (msg.type === type) {
          messages.push(msg);
        }
      } catch {
        // Ignore malformed payloads while collecting.
      }
    };

    const cleanup = () => {
      ws.removeEventListener('message', onMessage);
      resolve(messages);
    };

    ws.addEventListener('message', onMessage);
    setTimeout(cleanup, durationMs);
  });
}

async function authenticateAndSubscribe(
  ws: WebSocket,
  accessToken: string,
  channel: string,
  options?: { sdkVersion?: string; filters?: unknown; orFilters?: unknown },
): Promise<void> {
  sendJson(ws, {
    type: 'auth',
    token: accessToken,
    ...(options?.sdkVersion ? { sdkVersion: options.sdkVersion } : {}),
  });
  await waitForMessage(ws, 'auth_success');

  sendJson(ws, {
    type: 'subscribe',
    channel,
    ...(options?.filters ? { filters: options.filters } : {}),
    ...(options?.orFilters ? { orFilters: options.orFilters } : {}),
  });
  await waitForMessage(ws, 'subscribed', 3_000, (msg) => msg.channel === channel);
}

describe('Database live runtime', () => {
  const previous = parseConfig();
  beforeAll(() => {
    _resetD1SchemaCache();
    setConfig({
      ...previous,
      plugins: [],
      auth: {
        ...previous.auth, emailAuth: true,
        handlers: { ...previous.auth?.handlers, hooks: {
          ...previous.auth?.handlers?.hooks,
          enrich: (_auth, req) => ({ liveOwner: (req as Request).headers.get('X-Live-Test-Read') === 'owner' }),
        } },
      },
      serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
      // A dedicated table keeps the inline UNIQUE constraint out of other suites' posts fixture.
      database: { tables: { live_test_posts: {
        schema: { title: { type: 'string', unique: true }, status: { type: 'string' }, owner: { type: 'string' } },
        access: { read: (auth, record) => record.owner == null || (record.owner === auth?.id && auth?.meta?.liveOwner === true) },
      } } },
    });
  });
  afterAll(() => {
    setConfig(previous);
    _resetD1SchemaCache();
  });

  it('rejects namespace selectors and retired hub routes on the deployed Worker bindings', async () => {
    expect((await api('GET', '/api/db/connect-check?table=live_test_posts&namespace=shared')).status).toBe(400);
    expect((await api('GET', '/api/db/subscribe?channel=dblive:shared:live_test_posts', undefined, { Upgrade: 'websocket' })).status).toBe(400);
    const binding = env.DATABASE_LIVE as DurableObjectNamespace;
    const hub = binding.get(binding.idFromName('database-live:hub'));
    for (const path of ['/internal/event', '/internal/batch-event', '/internal/broadcast']) {
      const response = await hub.fetch('http://internal' + path, { method: 'POST', body: '{}' });
      expect(response.status, path).toBe(404);
    }
  });

  it('authenticates and delivers CRUD changes through /api/db/subscribe', async () => {
    const session = await createSession('db-live-crud');
    const channel = 'dblive:live_test_posts';
    const ws = await upgradeDatabaseLive({ table: 'live_test_posts' });

    try {
      await authenticateAndSubscribe(ws, session.accessToken, channel, { sdkVersion: '0.1.0' });

      const changePromise = waitForMessage(ws, 'db_change', 5_000, (msg) =>
        msg.channel === channel && msg.changeType === 'added',
      );

      const created = await createRecord('live_test_posts', {
        title: `database-live-${uid()}`,
        status: 'published',
      });

      const change = await changePromise;
      expect(change.channel).toBe(channel);
      expect(change.docId).toBe(created.id);
      expect(change.changeType).toBe('added');
      expect((change.data as JsonRecord).title).toBe(created.title);
    } finally {
      ws.close(1000, 'test cleanup');
    }
  });

  it('applies server-side filters inside DatabaseLiveDO', async () => {
    const session = await createSession('db-live-filter');
    const channel = 'dblive:live_test_posts';
    const ws = await upgradeDatabaseLive({ table: 'live_test_posts' });

    try {
      await authenticateAndSubscribe(ws, session.accessToken, channel, {
        sdkVersion: '0.1.0',
        filters: [['status', '==', 'published']],
      });

      const collector = collectMessages(ws, 'db_change', 1_500);

      await createRecord('live_test_posts', {
        title: `database-live-draft-${uid()}`,
        status: 'draft',
      });
      const published = await createRecord('live_test_posts', {
        title: `database-live-published-${uid()}`,
        status: 'published',
      });

      const messages = await collector;
      expect(messages).toHaveLength(1);
      expect(messages[0]?.docId).toBe(published.id);
      expect(((messages[0]?.data as JsonRecord) ?? {}).status).toBe('published');
    } finally {
      ws.close(1000, 'test cleanup');
    }
  });

  it('accepts object-form filter conditions emitted by native SDKs', async () => {
    const session = await createSession('db-live-object-filter');
    const channel = 'dblive:live_test_posts';
    const ws = await upgradeDatabaseLive({ table: 'live_test_posts' });

    try {
      await authenticateAndSubscribe(ws, session.accessToken, channel, {
        sdkVersion: '0.1.0',
        filters: [{ field: 'status', op: '==', value: 'published' }],
      });

      const collector = collectMessages(ws, 'db_change', 1_500);

      await createRecord('live_test_posts', {
        title: `database-live-object-filter-draft-${uid()}`,
        status: 'draft',
      });
      const published = await createRecord('live_test_posts', {
        title: `database-live-object-filter-published-${uid()}`,
        status: 'published',
      });

      const messages = await collector;
      expect(messages).toHaveLength(1);
      expect(messages[0]?.docId).toBe(published.id);
      expect(((messages[0]?.data as JsonRecord) ?? {}).status).toBe('published');
    } finally {
      ws.close(1000, 'test cleanup');
    }
  });

  it('accepts shorthand equality maps for server-side filters', async () => {
    const session = await createSession('db-live-shorthand-filter');
    const channel = 'dblive:live_test_posts';
    const ws = await upgradeDatabaseLive({ table: 'live_test_posts' });
    const matchingTitle = `database-live-shorthand-${uid()}`;

    try {
      await authenticateAndSubscribe(ws, session.accessToken, channel, {
        sdkVersion: '0.1.0',
        filters: { status: 'published', title: matchingTitle },
      });

      const collector = collectMessages(ws, 'db_change', 1_500);

      await createRecord('live_test_posts', {
        title: `database-live-shorthand-other-${uid()}`,
        status: 'published',
      });
      const published = await createRecord('live_test_posts', {
        title: matchingTitle,
        status: 'published',
      });

      const messages = await collector;
      expect(messages).toHaveLength(1);
      expect(messages[0]?.docId).toBe(published.id);
      expect(((messages[0]?.data as JsonRecord) ?? {}).title).toBe(matchingTitle);
    } finally {
      ws.close(1000, 'test cleanup');
    }
  });

  it('sends batch_changes to sdk-aware clients and individual events to legacy clients', async () => {
    const modernSession = await createSession('db-live-modern');
    const legacySession = await createSession('db-live-legacy');
    const channel = 'dblive:live_test_posts';
    const modernWs = await upgradeDatabaseLive({ table: 'live_test_posts' });
    const legacyWs = await upgradeDatabaseLive({ table: 'live_test_posts' });

    try {
      await authenticateAndSubscribe(modernWs, modernSession.accessToken, channel, { sdkVersion: '0.1.0' });
      await authenticateAndSubscribe(legacyWs, legacySession.accessToken, channel);

      const batchPromise = waitForMessage(modernWs, 'batch_changes', 5_000, (msg) => msg.channel === channel);
      const legacyCollector = collectMessages(legacyWs, 'db_change', 1_500);

      await batchInsertRecords('live_test_posts', Array.from({ length: 10 }, (_, index) => ({
        title: `database-live-batch-${uid()}-${index}`,
        status: 'published',
      })));

      const batch = await batchPromise;
      const legacyChanges = await legacyCollector;

      expect(Array.isArray(batch.changes)).toBe(true);
      expect((batch.changes as unknown[]).length).toBe(10);
      expect(legacyChanges).toHaveLength(10);
      expect(new Set(legacyChanges.map((change) => change.docId)).size).toBe(10);
    } finally {
      modernWs.close(1000, 'test cleanup');
      legacyWs.close(1000, 'test cleanup');
    }
  });

  it('delivers only permitted rows to flat table and document subscribers, with no events on rollback', async () => {
    const session = await createSession('db-live-private');
    const other = await createSession('db-live-other');
    const channel = 'dblive:live_test_posts';
    const id = `owned-${uid()}`;
    const doc = `${channel}:${id}`;
    const title = `first-${uid()}`;
    const tableWs = await upgradeDatabaseLive({ table: 'live_test_posts' });
    const docWs = await upgradeDatabaseLive({ table: 'live_test_posts', docId: id });
    const deniedWs = await upgradeDatabaseLive({ table: 'live_test_posts', docId: id });
    const root = { 'X-FlareBase-Service-Key': SK };
    try {
      await authenticateAndSubscribe(tableWs, session.accessToken, channel, { sdkVersion: '1.0.0' });
      await authenticateAndSubscribe(docWs, session.accessToken, doc, { sdkVersion: '1.0.0' });
      await authenticateAndSubscribe(deniedWs, other.accessToken, doc);

      const denied = collectMessages(deniedWs, 'db_change', 1_500);
      const added = waitForMessage(docWs, 'db_change', 4_000, msg => msg.changeType === 'added');
      await createRecord('live_test_posts', { id, title, owner: session.user.id });
      expect(await added).toMatchObject({ channel: doc, docId: id, data: { title } });

      const read = await api('GET', `/api/db/tables/live_test_posts/${id}`, undefined, { Authorization: `Bearer ${other.accessToken}` });
      expect(read.status).toBe(403);
      const rolledBack = collectMessages(tableWs, 'batch_changes', 1_500);
      const rejected = await api('POST', '/api/db/tables/live_test_posts/batch', {
        inserts: [{ id: `absent-${uid()}`, title: `rollback-${uid()}` }, { title }],
      }, root);
      expect(rejected.status).toBe(409);

      const updated = waitForMessage(docWs, 'db_change', 4_000, msg => msg.changeType === 'modified');
      expect((await api('PATCH', `/api/db/tables/live_test_posts/${id}`, { status: 'new' }, root)).status).toBe(200);
      expect(await updated).toMatchObject({ channel: doc, data: { status: 'new' } });
      const removed = waitForMessage(docWs, 'db_change', 4_000, msg => msg.changeType === 'removed');
      expect((await api('DELETE', `/api/db/tables/live_test_posts/${id}`, undefined, root)).status).toBe(200);
      expect(await removed).toMatchObject({ channel: doc, docId: id });
      expect(await denied).toEqual([]);
      expect(await rolledBack).toEqual([]);

      const batchTable = waitForMessage(tableWs, 'batch_changes', 4_000);
      const batchDoc = waitForMessage(docWs, 'db_change', 4_000);
      await batchInsertRecords('live_test_posts', [
        { id, title: `visible-${uid()}`, owner: session.user.id },
        { id: `hidden-${uid()}`, title: `private-${uid()}`, owner: other.user.id },
      ]);
      expect(await batchTable).toMatchObject({ total: 1, changes: [{ docId: id, event: 'added' }] });
      expect(await batchDoc).toMatchObject({ channel: doc, docId: id, changeType: 'added' });
    } finally {
      tableWs.close(1000, 'test cleanup');
      docWs.close(1000, 'test cleanup');
      deniedWs.close(1000, 'test cleanup');
    }
  });

  it('emits a data-free removal on filter exit and an addition on re-entry', async () => {
    const session = await createSession();
    const table = 'live_test_posts';
    const channel = `dblive:${table}`;
    const id = uid();
    const ws = await upgradeDatabaseLive({ table });
    const headers = { 'X-FlareBase-Service-Key': SK };
    try {
      await authenticateAndSubscribe(ws, session.accessToken, channel, { filters: [['status', '==', 'published']] });
      const added = waitForMessage(ws, 'db_change');
      await createRecord(table, { id, title: uid(), owner: session.user.id, status: 'published' });
      expect(await added).toMatchObject({ changeType: 'added', docId: id });
      for (const [status, changeType] of [['draft', 'removed'], ['published', 'added']]) {
        const pending = waitForMessage(ws, 'db_change');
        expect((await api('PATCH', `/api/db/tables/${table}/${id}`, { status }, headers)).status).toBe(200);
        const msg = await pending;
        expect(msg).toMatchObject({ changeType, docId: id, data: changeType === 'removed' ? null : { status } });
        expect(msg).not.toHaveProperty('before');
      }
    } finally {
      ws.close();
    }
  });

  it('broadcasts custom messages only to the exact custom channel', async () => {
    const session = await createSession('db-live-custom');
    const channel = 'dblive:$broadcast:news';
    const other = 'dblive:$presence:news';
    const ws = await upgradeDatabaseLive({ channel });
    const otherWs = await upgradeDatabaseLive({ channel: other });
    const key = { 'X-FlareBase-Service-Key': SK };
    try {
      await authenticateAndSubscribe(ws, session.accessToken, channel);
      await authenticateAndSubscribe(otherWs, session.accessToken, other);
      expect((await api('POST', '/api/db/broadcast', { channel, event: 'notice' })).status).toBe(403);
      expect((await api('POST', '/api/db/broadcast', { channel: 'dblive:live_test_posts', event: 'notice' }, key)).status).toBe(400);
      const unrelated = collectMessages(otherWs, 'broadcast_event', 750);
      const received = waitForMessage(ws, 'broadcast_event');
      expect((await api('POST', '/api/db/broadcast', { channel, event: 'notice', payload: { version: 1 } }, key)).status).toBe(200);
      expect(await received).toEqual({ type: 'broadcast_event', channel, event: 'notice', payload: { version: 1 } });
      expect(await unrelated).toEqual([]);
    } finally {
      ws.close(1000, 'test cleanup');
      otherWs.close(1000, 'test cleanup');
    }
  });
});
