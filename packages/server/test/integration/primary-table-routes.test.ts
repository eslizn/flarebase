import { env, SELF } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';

beforeEach(() => _resetD1SchemaCache());

it('lets a business user write and read a configured table directly through DB', async () => {
  const previous = parseConfig();
  setConfig({
    auth: { emailAuth: true },
    serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
    database: {
      tables: {
        primary_notes: {
          schema: { owner: { type: 'string' }, text: { type: 'string' } },
          access: {
            insert: (auth) => auth !== null,
            read: async (auth, record) => auth?.id === record.owner,
          },
          handlers: {
            hooks: {
              beforeInsert: (_auth, record) => record.text === 'assign-reserved-id'
                ? { id: 'search' }
                : undefined,
            },
          },
        },
      },
    },
  });

  const origin = 'http://localhost';
  const tablePath = '/api/db/tables/primary_notes';
  const password = 'LocalSmoke1234!';
  const email = `primary-${crypto.randomUUID()}@example.test`;
  function http(path: string, body?: object, token?: string, headers?: Record<string, string>) {
    return SELF.fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  try {
    expect((await http('/api/auth/signup', { email, password })).status).toBe(201);
    const login = await http('/api/auth/signin', { email, password });
    expect(login.status).toBe(200);
    const { user, accessToken } = await login.json<{ user: { id: string }; accessToken: string }>();
    const data = { owner: user.id, text: 'the same primary database' };
    expect((await http(tablePath, data)).status).toBe(403);
    expect((await http(`${tablePath}?instance=old`, data, accessToken)).status).toBe(400);
    expect((await http(tablePath, { ...data, id: 'invalid:id' }, accessToken)).status).toBe(400);
    for (const reserved of ['count', 'search']) {
      const rejected = await http(tablePath, { ...data, id: reserved }, accessToken);
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({ message: expect.stringContaining('reserved') });
    }
    expect((await http(tablePath, { ...data, text: 'assign-reserved-id' }, accessToken)).status).toBe(400);
    const inserted = await http(tablePath, data, accessToken);
    expect(inserted.status).toBe(201);
    const { id } = await inserted.json<{ id: string }>();
    const readPath = `${tablePath}/${id}`;
    expect((await http(readPath)).status).toBe(403);
    expect((await http(`${readPath}?dbKey=old`, undefined, accessToken)).status).toBe(400);
    const selected = await http(`${readPath}?fields=text`, undefined, accessToken);
    expect(selected.status).toBe(200);
    await expect(selected.json()).resolves.toEqual({ text: data.text });

    const stored = await (env.DB as D1Database).prepare(
      'SELECT primary_notes.text FROM primary_notes JOIN _users ON _users.id = primary_notes.owner WHERE primary_notes.id = ?',
    ).bind(id).first('text');
    expect(stored).toBe(data.text);
    await expect((env.DB as D1Database).prepare(
      "SELECT COUNT(*) AS total FROM primary_notes WHERE id IN ('count', 'search')",
    ).first('total')).resolves.toBe(0);

    const serviceHeaders = {
      'X-FlareBase-Service-Key': env.SERVICE_KEY as string,
    };
    for (const suffix of ['', '/count', '/' + user.id]) {
      const internal = await http('/api/db/tables/_users' + suffix, undefined, undefined, serviceHeaders);
      expect(internal.status).toBe(404);
    }
    expect((await http(`${tablePath}/count?instance=old`, undefined, accessToken)).status).toBe(400);
    expect((await http(`${tablePath}?dbKey=old`, undefined, accessToken)).status).toBe(400);

    // Excluded records appear before, between and after allowed rows in provider order.
    // A recursive insert exercises the read-rule scan across more than one D1 query.
    await (env.DB as D1Database).prepare(`
      WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 202)
      INSERT INTO primary_notes (id, owner, text)
      SELECT printf('b-%04d', x), 'different-owner', 'hidden' FROM seq
    `).run();
    expect((await http(tablePath, { ...data, id: 'a-visible', text: 'first' }, accessToken)).status).toBe(201);
    expect((await http(tablePath, { ...data, id: 'c-visible', text: 'last' }, accessToken)).status).toBe(201);
    expect((await http(tablePath, { ...data, id: 'z-hidden', owner: 'different-owner' }, accessToken)).status).toBe(201);
    const restricted = encodeURIComponent(JSON.stringify([['id', '>=', 'a']]));
    const firstPage = await http(`${tablePath}?filter=${restricted}&fields=text&limit=1&includeTotal=true`, undefined, accessToken);
    expect(firstPage.status).toBe(200);
    await expect(firstPage.json()).resolves.toEqual({
      items: [{ text: 'first' }], total: 2, hasMore: true, cursor: 'a-visible', page: 1, perPage: 1,
    });
    const next = await http(`${tablePath}?filter=${restricted}&fields=text&limit=1&after=a-visible`, undefined, accessToken);
    expect(next.status).toBe(200);
    await expect(next.json()).resolves.toMatchObject({
      items: [{ text: 'last' }], total: null, hasMore: false, cursor: null,
    });
    const offsetPage = await http(`${tablePath}?filter=${restricted}&fields=text&limit=1&page=2&sort=text:desc`, undefined, accessToken);
    await expect(offsetPage.json()).resolves.toMatchObject({ items: [{ text: 'first' }], hasMore: false });
    for (const endpoint of [tablePath, `${tablePath}/search`]) {
      const search = endpoint.endsWith('/search') ? '&search=st' : '';
      const request = (params: string) => http(`${endpoint}?filter=${restricted}&fields=text&${params}${search}`, undefined, accessToken);
      expect((await request('limit=1extra')).status).toBe(400);
      await expect((await request('limit=1&offset=1')).json()).resolves.toMatchObject({ page: 1, perPage: 1, items: [{ text: 'last' }] });
      await expect((await request('limit=1&after=a-visible&offset=20&page=9')).json()).resolves.toMatchObject({
        page: 9, perPage: 1, total: null, items: [{ text: 'last' }],
      });
    }
    const bounded = await http(`${tablePath}?filter=${restricted}&fields=id,text&limit=1&maxResponseBytes=800`, undefined, accessToken);
    const bytePage = await bounded.json<{ returnedBytes: number; cursor: string; hasMore: boolean }>();
    expect(bytePage).toMatchObject({ returnedBytes: expect.any(Number), hasMore: true });
    expect(bytePage.returnedBytes).toBeLessThanOrEqual(800);
    const boundedNext = await http(`${tablePath}?filter=${restricted}&limit=1&maxResponseBytes=800&responseAfter=${bytePage.cursor}`, undefined, accessToken);
    await expect(boundedNext.json()).resolves.toMatchObject({ items: [{ id: 'c-visible', text: 'last' }], hasMore: false });
    const countPath = `${tablePath}/count?filter=${restricted}`;
    await expect((await http(countPath, undefined, accessToken)).json()).resolves.toEqual({ total: 2 });
    await expect((await http(countPath)).json()).resolves.toEqual({ total: 0 });
    await expect((await http(countPath, undefined, undefined, serviceHeaders)).json()).resolves.toEqual({ total: 205 });
    await expect((await http(`${tablePath}?includeTotal=true&filter=${restricted}`)).json()).resolves.toMatchObject({
      total: 0, items: [], cursor: null, hasMore: false,
    });
    expect((await http(countPath, undefined, undefined, { 'X-FlareBase-Service-Key': 'invalid' })).status).toBe(401);
  } finally {
    setConfig(previous);
  }
});

it('rejects a broad exact count rather than returning a partial read-rule total', async () => {
  const previous = parseConfig();
  setConfig({
    database: { tables: { policy_scan_notes: {
      schema: { label: { type: 'string' } },
      access: { read: (_auth, record) => record.label === 'visible' },
    } } },
  });
  const countPath = 'http://localhost/api/db/tables/policy_scan_notes/count';
  try {
    await expect((await SELF.fetch(countPath)).json()).resolves.toEqual({ total: 0 });
    expect((await SELF.fetch(countPath, { headers: { 'X-FlareBase-Service-Key': 'no-configured-key' } })).status).toBe(401);
    await (env.DB as D1Database).prepare(`
      WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 4001)
      INSERT INTO policy_scan_notes (id, label)
      SELECT printf('p-%04d', x), 'visible' FROM seq
    `).run();
    const tooBroad = await SELF.fetch(countPath);
    expect(tooBroad.status).toBe(503);
    await expect(tooBroad.json()).resolves.toMatchObject({ message: expect.stringContaining('Narrow the filters') });
    const filter = encodeURIComponent(JSON.stringify([['id', '>=', 'p-4000']]));
    await expect((await SELF.fetch(`${countPath}?filter=${filter}`)).json()).resolves.toEqual({ total: 2 });
  } finally {
    setConfig(previous);
  }
});

it('searches the configured table while paging and counting only authorized matches', async () => {
  const previous = parseConfig();
  setConfig({
    serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
    database: { tables: { primary_search_notes: {
      schema: { text: { type: 'string' }, public: { type: 'boolean' } },
      fts: ['text'],
      access: { insert: true, read: (_auth, record) => record.public === true },
    } } },
  });
  const path = 'http://localhost/api/db/tables/primary_search_notes';
  const serviceHeaders = { 'X-FlareBase-Service-Key': env.SERVICE_KEY as string };
  const searchPath = `${path}/search`;
  try {
    expect((await SELF.fetch(searchPath)).status).toBe(400);
    expect((await SELF.fetch(`${searchPath}?search=%20%20`)).status).toBe(400);
    expect((await SELF.fetch(`${searchPath}?search=alpha&dbKey=old`)).status).toBe(400);
    expect((await SELF.fetch('http://localhost/api/db/tables/_users/search?search=alpha', {
      headers: serviceHeaders,
    })).status).toBe(404);
    for (const [id, text, isPublic] of [
      ['a-visible', 'alpha first', true],
      ['b-hidden', 'alpha hidden', false],
      ['c-visible', 'alpha last 한지', true],
      ['d-other', 'not a match', true],
    ] as const) {
      const created = await SELF.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, text, public: isPublic }),
      });
      expect(created.status).toBe(201);
    }
    const partial = await SELF.fetch(`${searchPath}?search=alpha&limit=1&includeTotal=true&fields=text`);
    expect(partial.status).toBe(200);
    await expect(partial.json()).resolves.toMatchObject({
      items: [{ text: 'alpha first' }], total: 2, cursor: 'a-visible', hasMore: true,
    });
    const continuation = await SELF.fetch(`${searchPath}?search=alpha&limit=1&after=a-visible`);
    expect(continuation.status).toBe(200);
    const last = await continuation.json<{ items: Array<Record<string, unknown>> }>();
    expect(last).toMatchObject({ items: [{ id: 'c-visible', text: 'alpha last 한지' }], hasMore: false });
    expect(last.items[0]).not.toHaveProperty('rank');
    expect(last.items[0]).not.toHaveProperty('text_highlighted');

    const short = await SELF.fetch(`${searchPath}?search=${encodeURIComponent('한지')}&includeTotal=true`);
    await expect(short.json()).resolves.toMatchObject({ items: [{ id: 'c-visible' }], total: 1 });
    const trusted = await SELF.fetch(`${searchPath}?search=alpha&includeTotal=true`, { headers: serviceHeaders });
    await expect(trusted.json()).resolves.toMatchObject({ total: 3 });

    await (env.DB as D1Database).prepare('DROP TRIGGER "primary_search_notes_ai"').run();
    const missingArtifact = await SELF.fetch(`${searchPath}?search=alpha`);
    expect(missingArtifact.status).toBe(503);
    await expect(missingArtifact.json()).resolves.toMatchObject({ message: expect.stringContaining('FTS artifacts') });
  } finally {
    setConfig(previous);
  }
});

it('updates and deletes with table rules and rejects mutations authorized against a stale row', async () => {
  const previous = parseConfig();
  const db = env.DB as D1Database;
  const moveOwner = (id: unknown) => db.prepare("UPDATE primary_write_notes SET owner = 'previously-denied' WHERE id = ?")
    .bind(id).run();
  setConfig({
    serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
    database: { tables: { primary_write_notes: {
      schema: {
        owner: { type: 'string' }, text: { type: 'string' },
        count: { type: 'number' }, note: { type: 'json' }, published: { type: 'boolean' },
      },
      access: {
        insert: true, read: true,
        update: (_auth, row) => row.published === true && row.owner === 'allowed',
        delete: (_auth, row) => row.published === true && row.owner === 'allowed',
      },
      handlers: { hooks: {
        beforeUpdate: async (_auth, before, changed) => {
          if (changed.text === 'race-update') await moveOwner(before.id);
          if (changed.text === 'needs-hook') return { text: 'from-hook' };
        },
        beforeDelete: async (_auth, before) => {
          if (before.text === 'race-delete') await moveOwner(before.id);
        },
      } },
    } } },
  });
  const path = 'http://localhost/api/db/tables/primary_write_notes';
  const serviceHeaders = { 'X-FlareBase-Service-Key': env.SERVICE_KEY as string };
  const request = (method: string, suffix: string, body?: object, headers?: Record<string, string>) => SELF.fetch(path + suffix, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const records = { owner: 'allowed', text: 'original', count: 1, note: { stable: true }, published: true };
  try {
    for (const [id, row] of [
      ['normal', records],
      ['denied', { ...records, published: false }],
      ['stale-update', records],
      ['stale-delete', { ...records, text: 'race-delete' }],
    ] as const) {
      expect((await request('POST', '', { id, ...row })).status).toBe(201);
    }
    expect((await request('PATCH', '/missing', { text: 'none' })).status).toBe(404);
    expect((await request('PATCH', '/normal?instance=old', { text: 'no change' })).status).toBe(400);
    expect((await request('DELETE', '/normal?dbKey=old')).status).toBe(400);
    expect((await request('DELETE', '/search')).status).toBe(400);
    expect((await SELF.fetch(path + '/normal', { method: 'PATCH' })).status).toBe(400);
    expect((await request('PATCH', '/denied', { text: 'denied' })).status).toBe(403);
    expect((await request('DELETE', '/denied')).status).toBe(403);
    expect((await request('PATCH', '/normal', { count: { $op: 'increment', value: 'bad' } })).status).toBe(400);
    const changed = await request('PATCH', '/normal', {
      id: 'claimed-id', text: 'needs-hook', count: { $op: 'increment', value: 2 }, note: { $op: 'deleteField' },
    });
    expect(changed.status).toBe(200);
    await expect(changed.json()).resolves.toMatchObject({
      id: 'normal', text: 'from-hook', count: 3, note: null, published: true,
    });
    const deniedUpdate = await request('PATCH', '/stale-update', { text: 'race-update' });
    expect(deniedUpdate.status).toBe(409);
    await expect((await request('GET', '/stale-update')).json()).resolves.toMatchObject({
      owner: 'previously-denied', text: 'original',
    });
    expect((await request('DELETE', '/stale-delete')).status).toBe(409);
    await expect((await request('GET', '/stale-delete')).json()).resolves.toMatchObject({
      owner: 'previously-denied', text: 'race-delete',
    });
    const deleted = await request('DELETE', '/normal');
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toEqual({ deleted: true });
    expect((await request('DELETE', '/normal')).status).toBe(404);
    expect((await request('DELETE', '/denied', undefined, serviceHeaders)).status).toBe(200);
    const internal = await SELF.fetch('http://localhost/api/db/tables/_users/test-user', {
      method: 'DELETE', headers: serviceHeaders,
    });
    expect(internal.status).toBe(404);
  } finally {
    setConfig(previous);
  }
});

it('uses the same fail-closed decisions for public writes, reads and the admin Rules simulator', async () => {
  const previous = parseConfig();
  const invalid = async () => ({ allow: true }) as unknown as boolean;
  const tableName = 'primary_rules_predicate';
  const adminKey = env.SERVICE_KEY as string;
  setConfig({
    release: true,
    database: { tables: {
      [tableName]: {
        schema: { value: { type: 'text' } },
        access: { insert: invalid, read: invalid, update: invalid, delete: invalid },
      },
    } },
    serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }] },
  });
  try {
    const base = 'http://localhost';
    const table = '/api/db/tables/' + tableName;
    const id = 'rule-' + crypto.randomUUID();
    const api = (method: string, path: string, body?: unknown, trusted = false) => SELF.fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(trusted ? { 'X-FlareBase-Service-Key': adminKey } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect((await api('POST', table, { id, value: 'original' }, true)).status).toBe(201);
    expect((await api('GET', table + '/' + id)).status).toBe(403);
    const listed = await api('GET', table + '?includeTotal=true');
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({ items: [], total: 0 });
    expect((await api('POST', table, { value: 'untrusted insert' })).status).toBe(403);
    expect((await api('PATCH', table + '/' + id, { value: 'untrusted update' })).status).toBe(403);
    expect((await api('DELETE', table + '/' + id)).status).toBe(403);
    expect((await api('POST', table + '/batch', { inserts: [{ value: 'untrusted batch' }] })).status).toBe(403);

    const simulation = await api('POST', '/admin/api/data/rules-test', {
      table: tableName, auth: null, record: { id }, operations: ['read', 'insert', 'update', 'delete'],
    }, true);
    expect(simulation.status).toBe(200);
    const { results } = await simulation.json<{ results: Array<{ operation: string; allowed: boolean }> }>();
    expect(results.map(({ operation, allowed }) => [operation, allowed])).toEqual([
      ['read', false], ['insert', false], ['update', false], ['delete', false],
    ]);
    const stored = await api('GET', table + '/' + id, undefined, true);
    expect(stored.status).toBe(200);
    await expect(stored.json()).resolves.toMatchObject({ value: 'original' });
  } finally {
    setConfig(previous);
  }
});

it('rejects retired routes even with a valid Service Key while scoped access to the primary catalog still works', async () => {
  const previous = parseConfig();
  const table = 'primary_boundary_notes';
  const id = 'boundary-' + crypto.randomUUID();
  const rootHeaders = { 'X-FlareBase-Service-Key': env.SERVICE_KEY as string };
  const scoped = 'jb_read-note_scope-fixture';
  setConfig({
    release: true,
    database: { tables: { [table]: { schema: { title: { type: 'text' } } } } },
    serviceKeys: { keys: [
      { kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' },
      { kid: 'read-note', tier: 'scoped', scopes: ['db:table:' + table + ':read'], secretSource: 'inline', inlineSecret: scoped },
    ] },
  });
  const url = 'http://localhost/api/db';
  const flat = url + '/tables/' + table;
  const json = { ...rootHeaders, 'Content-Type': 'application/json' };
  try {
    for (const prefix of [url + '/shared/tables/', url + '/workspace/ws-1/tables/']) {
      for (const suffix of ['', '/count', '/search?search=boundary', '/' + id]) {
        const res = await SELF.fetch(prefix + table + suffix, { headers: rootHeaders });
        expect(res.status).toBe(404);
      }
      expect((await SELF.fetch(prefix + table, {
        method: 'POST', headers: json, body: JSON.stringify({ id, title: 'must not be inserted' }),
      })).status).toBe(404);
    }
    expect((await SELF.fetch(flat + '/' + id, { headers: rootHeaders })).status).toBe(404);
    expect((await SELF.fetch(flat, { method: 'POST', headers: json, body: JSON.stringify({ id, title: 'boundary' }) })).status).toBe(201);
    expect((await SELF.fetch(flat + '/' + id)).status).toBe(403);
    expect((await SELF.fetch(flat + '/' + id, { headers: { Authorization: 'Bearer ' + scoped } })).status).toBe(200);
    expect((await SELF.fetch(flat + '/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + scoped } })).status).toBe(401);
    expect((await SELF.fetch(flat + '/' + id, { headers: rootHeaders })).status).toBe(200);
  } finally {
    setConfig(previous);
  }
});
