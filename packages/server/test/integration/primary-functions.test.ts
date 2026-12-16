import { createExecutionContext, createScheduledController, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { FlareBaseConfig, FunctionDefinition } from '@flarebase/shared';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';
import {
  getFunctionsByTrigger, getRegisteredFunctions, rebuildCompiledRoutes, registerFunction, registerPluginFunctions, type FunctionContext,
} from '../../src/lib/functions.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';
import worker from '../../src/index.js';
import type { Env } from '../../src/types.js';
import { executeAuthHook } from '../../src/routes/auth.js';

const base = 'http://localhost';
const key = { 'X-FlareBase-Service-Key': 'test-service-key-for-admin' };

const send = (method: string, path: string, body?: unknown) => SELF.fetch(base + path, {
  method, headers: { ...key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function configure(config: FlareBaseConfig, functions: Record<string, FunctionDefinition>) {
  await SELF.fetch(base + '/api/health');
  const initial = parseConfig();
  const registry = getRegisteredFunctions();
  const originalKeys = new Set(registry.keys());
  _resetD1SchemaCache();
  setConfig({ ...config, serviceKeys: {
    keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' }],
  } });
  for (const [name, definition] of Object.entries(functions)) registerFunction(name, definition);
  registerPluginFunctions(config.plugins);
  rebuildCompiledRoutes();
  return () => {
    for (const name of registry.keys()) if (!originalKeys.has(name)) registry.delete(name);
    rebuildCompiledRoutes();
    setConfig(initial);
  };
}

it.each(['d1', 'do'] as const)('runs app and plugin triggers for committed %s rows', async (storage) => {
  const table = storage === 'do' ? 'primary_trigger_do_notes' : 'primary_trigger_notes';
  const auditTable = `primary_trigger_${storage}_audit`;
  const gateTable = `primary_trigger_${storage}_gate`;
  expect(env).not.toHaveProperty('CONTROL_DB');
  const pluginTrigger: FunctionDefinition = {
    trigger: { type: 'db', table, event: 'insert' },
    async handler(value) {
      const ctx = value as FunctionContext;
      await ctx.admin.table(auditTable).insert({
        event: 'plugin', rowId: ctx.data?.after?.id, trigger: ctx.trigger, marker: ctx.pluginConfig?.marker,
      });
    },
  };
  const track = (event: 'insert' | 'update' | 'delete'): FunctionDefinition => ({
    trigger: { type: 'db', table, event },
    async handler(value) {
      const ctx = value as FunctionContext;
      // The callback runs after the committed snapshot is readable through the public table machinery.
      const rowId = ctx.data?.after?.id ?? ctx.data?.before?.id;
      let state = 'missing';
      try {
        const stored = await ctx.admin.table(table).doc(String(rowId)).get();
        state = String(stored.title);
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
      }
      await ctx.admin.table(auditTable).insert({ event, rowId, state, trigger: ctx.trigger, images: ctx.data });
    },
  });
  const dispose = await configure({
    release: true,
    database: { tables: {
      [table]: {
        storage,
        schema: { title: { type: 'string', unique: true } },
        handlers: { hooks: {
          async beforeInsert(_auth, _row, ctx) {
            if (!await ctx.db.exists(gateTable, { id: 'enabled' })) throw new Error('Blocked by trusted table hook.');
          },
        } },
      },
      [gateTable]: {},
    } },
    plugins: [{
      name: 'primary-trigger-plugin', version: '1.0.0', pluginApiVersion: 1, config: { marker: 'plugin-config' },
      functions: { created: pluginTrigger },
      tables: { [auditTable]: { schema: {
        event: { type: 'string' }, rowId: { type: 'string' }, state: { type: 'string' },
        marker: { type: 'string' }, images: { type: 'json' }, trigger: { type: 'json' },
      } } },
    }],
  }, {
    'primary-trigger-insert': track('insert'),
    'primary-trigger-update': track('update'),
    'primary-trigger-delete': track('delete'),
  });
  try {
    const path = `/api/db/tables/${table}`;
    const auditPath = `/api/db/tables/${auditTable}`;
    expect((await send('POST', path, { id: 'not-authorized-by-hook', title: 'blocked' })).status).toBe(403);
    expect((await send('POST', `/api/db/tables/${gateTable}`, { id: 'enabled' })).status).toBe(201);
    const events = async () => (await (await send('GET', auditPath)).json<{ items: Record<string, unknown>[] }>()).items;
    expect((await send('POST', path, { id: 'n1', title: 'first' })).status).toBe(201);
    await expect.poll(async () => (await events()).length).toBe(2);
    expect((await send('POST', path + '/batch', {
      inserts: [{ id: 'rolled-back', title: 'temporary' }, { id: 'conflict', title: 'first' }],
    })).status).toBe(409);
    expect((await send('POST', path + '/batch', {
      updates: [{ id: 'n1', data: { title: 'second' } }],
    })).status).toBe(200);
    await expect.poll(async () => (await events()).length).toBe(3);
    expect((await send('POST', path + '/batch-by-filter', {
      action: 'delete', filter: [['id', '==', 'n1']],
    })).status).toBe(200);
    await expect.poll(async () => (await events()).length).toBe(4);
    const audit = await events();
    expect(audit.every(row => row.rowId === 'n1')).toBe(true);
    expect(audit.find(row => row.event === 'insert')).toMatchObject({
      state: 'first', images: { after: { title: 'first' } },
    });
    expect(audit.find(row => row.event === 'plugin')).toMatchObject({ marker: 'plugin-config' });
    expect(audit.find(row => row.event === 'update')).toMatchObject({
      state: 'second', images: { before: { title: 'first' }, after: { title: 'second' } },
    });
    expect(audit.find(row => row.event === 'delete')).toMatchObject({
      state: 'missing', images: { before: { title: 'second' } },
    });
    for (const row of audit) {
      expect(row.trigger).toMatchObject({ table });
      expect(row.trigger).not.toHaveProperty('namespace');
      expect(row.trigger).not.toHaveProperty('id');
    }
  } finally {
    dispose();
  }
});

it('keeps searchRelated in trusted functions and routes chained table operations to one DB', async () => {
  const input = {
    query: 'needle', includeTotal: true, limit: 5,
    order: [{ field: 'id', direction: 'asc' }],
    relation: { localField: 'parentId', table: 'primary_fn_parents', whereAll: [['visible', '==', true]] },
  };
  const dispose = await configure({
    database: { tables: {
      primary_fn_parents: { schema: { visible: { type: 'boolean' } } },
      primary_fn_children: { schema: {
        parentId: { type: 'string', references: 'primary_fn_parents' }, text: { type: 'string' },
      } },
    } },
  }, {
    'primary-function-probe': {
      trigger: { type: 'http', method: 'POST' },
      async handler(value) {
        const ctx = value as FunctionContext;
        const children = ctx.admin.table('primary_fn_children');
        const related = await children.searchRelated(input);
        const results = await children.where('id', '==', 'child-a').updateMany({ text: 'changed' });
        let denied: unknown;
        try {
          await children.searchRelated({ ...input, relation: { ...input.relation, table: '_users' } });
        } catch (error) {
          denied = (error as { status?: number }).status;
        }
        let restricted: unknown;
        try {
          await ctx.admin.table('_users').getList();
        } catch (error) {
          restricted = (error as { status?: number }).status;
        }
        let oversized: unknown;
        try {
          await children.insertMany(Array.from({ length: 101 }, () => ({ parentId: 'parent-a', text: 'must not commit' })));
        } catch (error) {
          oversized = (error as { status?: number }).status;
        }
        const upsert = await children.upsert({ id: 'child-a', text: 'updated by trusted function' });
        const hasLegacyDb = Object.hasOwn(ctx, 'db') || Object.hasOwn(ctx.admin, 'db');
        const query = children.limit(1).maxResponseBytes(512);
        const bounded = await query.getList();
        const after = bounded.cursor ? await query.after(bounded.cursor).getList() : null;
        // Lookahead pagination reports hasMore: false on an exact terminal page while bounded cursor reaches the empty tail.
        const terminal = after?.cursor ? await query.after(after.cursor).getList() : null;
        return { related, results, upsert, denied, restricted, oversized, hasLegacyDb, count: await children.count(), bounded, after, terminal };
      },
    },
  });
  try {
    const parents = '/api/db/tables/primary_fn_parents';
    const children = '/api/db/tables/primary_fn_children';
    expect((await send('POST', parents + '/batch', { inserts: [
      { id: 'parent-a', visible: true }, { id: 'parent-b', visible: false },
    ] })).status).toBe(200);
    expect((await send('POST', children + '/batch', { inserts: [
      { id: 'child-a', parentId: 'parent-a', text: 'needle for a' },
      { id: 'child-b', parentId: 'parent-b', text: 'needle for b' },
    ] })).status).toBe(200);
    expect((await send('POST', children + '/search-related', input)).status).toBe(404);
    expect((await SELF.fetch(base + children + '/search-related', {
      method: 'POST', headers: { ...key, 'Content-Type': 'application/json', 'X-FlareBase-Internal': 'true' },
      body: JSON.stringify(input),
    })).status).toBe(404);
    const response = await send('POST', '/api/functions/primary-function-probe', {});
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      related: { total: 1, items: [{ id: 'child-a' }] },
      results: { totalProcessed: 1, totalSucceeded: 1, errors: [] },
      upsert: { action: 'updated', item: { id: 'child-a', text: 'updated by trusted function' } },
      denied: 400, restricted: 404, oversized: 400, hasLegacyDb: false, count: 2,
      bounded: { items: [{ id: 'child-a' }], hasMore: true, returnedBytes: expect.any(Number) },
      after: { items: [{ id: 'child-b' }], hasMore: false, cursor: expect.stringMatching(/^~flarebase-response-cursor-v1\./), returnedBytes: expect.any(Number) },
      terminal: { items: [], hasMore: false, cursor: null },
    });
    await expect((await send('GET', children + '/child-a')).json()).resolves.toMatchObject({ text: 'updated by trusted function' });
  } finally {
    dispose();
  }
});

it('delivers a versioned plugin schedule once using the primary D1 and no control binding', async () => {
  expect(env).not.toHaveProperty('CONTROL_DB');
  const pluginName = 'primary-schedule-plugin';
  const functionName = 'report';
  const event = { cron: '11 * * * *', scheduledTime: Date.parse('2026-04-01T00:11:00Z') };
  const report: FunctionDefinition = {
    trigger: { type: 'schedule', cron: event.cron },
    async handler(value) {
      const ctx = value as FunctionContext;
      await ctx.admin.table('primary_plugin_schedule_probe').insert({
        delivery: ctx.data?.after?.deliveryId,
      });
    },
  };
  const dispose = await configure({
    release: true,
    database: {},
    plugins: [{
      name: pluginName,
      version: '2.0.0',
      pluginApiVersion: 1,
      config: {},
      functions: { [functionName]: report },
      tables: { primary_plugin_schedule_probe: { schema: { delivery: { type: 'string' } } } },
    }],
  }, {});
  try {
    const runtimeEnv = env as unknown as Env;
    const itemId = 'plugin-function:primary-schedule-plugin/report';
    const durableState = () => runtimeEnv.DB.prepare(
      'SELECT status, attempt FROM _scheduled_delivery_items WHERE cron = ? AND scheduled_time = ? AND item_id = ?',
    ).bind(event.cron, event.scheduledTime, itemId).first();
    for (let delivery = 0; delivery < 2; delivery++) {
      const execution = createExecutionContext();
      await worker.scheduled(createScheduledController(event), runtimeEnv, execution);
      await waitOnExecutionContext(execution);
      await expect(durableState()).resolves.toEqual({ status: 'succeeded', attempt: 1 });
    }

    const response = await send('GET', '/api/db/tables/primary_plugin_schedule_probe');
    expect(response.status).toBe(200);
    const { items } = await response.json<{ items: { delivery: string }[] }>();
    expect(items).toHaveLength(1);
    expect(items[0]?.delivery).toContain('plugin-function:primary-schedule-plugin/report');
    const version = await runtimeEnv.DB.prepare(
      "SELECT key FROM _meta WHERE key GLOB 'plugin_version:*'",
    ).first();
    expect(version).toBeNull();
  } finally {
    dispose();
  }
});

it('uses plugin-only catalog and flat functions across HTTP, auth, and storage hooks', async () => {
  const table = 'plugin_runtime_probe';
  const name = 'probe-plugin';
  const http: FunctionDefinition = {
    trigger: { type: 'http', method: 'GET' },
    async handler(value) {
      const ctx = value as FunctionContext;
      const db = ctx.admin.table(table);
      const selected = await db.where('event', '==', 'storage').getList();
      return {
        tag: ctx.pluginConfig?.tag,
        count: await db.count(),
        selected: selected.items.map(row => row.id),
        app: await ctx.admin.functions.call('probe-app-config'),
        other: await ctx.admin.functions.call('probe-other-config'),
      };
    },
  };
  const dispose = await configure({
    release: true,
    storage: { buckets: { plugin_probe_uploads: {} } },
    plugins: [{
      name, pluginApiVersion: 1, config: { tag: 'injected' },
      tables: { [table]: { schema: { event: { type: 'string' } } } },
      functions: { 'probe-state': http },
      hooks: {
        async beforeUpload(value) {
          const ctx = value as FunctionContext;
          await ctx.admin.table(table).insert({ id: 'storage', event: 'storage' });
        },
        async beforeSignIn(value) {
          const ctx = value as FunctionContext;
          await expect(ctx.admin.auth.deleteUser('protected')).rejects.toThrow(/not available inside auth hooks/);
          await ctx.admin.table(table).insert({ id: 'auth', event: 'auth' });
        },
      },
    }, {
      name: 'other-probe-plugin', pluginApiVersion: 1, config: { tag: 'other' },
      functions: {
        'probe-other-config': {
          trigger: { type: 'http', method: 'POST' },
          handler: async (value) => ({ tag: (value as FunctionContext).pluginConfig?.tag ?? null }),
        },
      },
    }],
  }, {
    'probe-app-config': {
      trigger: { type: 'http', method: 'POST' },
      handler: async (value) => ({ tag: (value as FunctionContext).pluginConfig?.tag ?? null }),
    },
  });
  try {
    await executeAuthHook(env as unknown as Env, createExecutionContext(), 'beforeSignIn', {
      id: 'example-user',
    }, { blocking: true });
    const form = new FormData();
    form.append('file', new Blob(['probe'], { type: 'text/plain' }), 'flat-plugin-probe.txt');
    form.append('key', 'flat-plugin-probe.txt');
    const upload = await SELF.fetch(base + '/api/storage/plugin_probe_uploads/upload', {
      method: 'POST', headers: key, body: form,
    });
    expect(upload.status, await upload.text()).toBe(201);
    const flatFunction = await send('GET', '/api/functions/probe-state');
    expect(flatFunction.status).toBe(200);
    await expect(flatFunction.json()).resolves.toEqual({
      tag: 'injected', count: 2, selected: ['storage'], app: { tag: null }, other: { tag: 'other' },
    });
    expect((await send('GET', '/api/functions/probe-plugin/probe-state')).status).toBe(404);
    expect((await send('GET', '/api/db/tables/probe-plugin%2Fplugin_runtime_probe')).status).toBe(404);
    await expect((await send('GET', `/api/db/tables/${table}/auth`)).json()).resolves.toMatchObject({ event: 'auth' });
    await expect((await send('GET', `/api/db/tables/${table}/storage`)).json()).resolves.toMatchObject({ event: 'storage' });
  } finally {
    await send('DELETE', '/api/storage/plugin_probe_uploads/flat-plugin-probe.txt');
    dispose();
  }
});

it('rejects an app/plugin function name collision without replacing the app handler', async () => {
  const sharedName = 'flat-collision-probe';
  const app: FunctionDefinition = { trigger: { type: 'http', method: 'GET' }, handler: async () => 'app' };
  const other: FunctionDefinition = { trigger: { type: 'http', method: 'POST' }, handler: async () => 'plugin' };
  const dispose = await configure({}, { [sharedName]: app });
  try {
    expect(() => registerPluginFunctions([{
      name: 'conflicting-plugin', pluginApiVersion: 1, config: {}, functions: { [sharedName]: other },
    }])).toThrow(/Duplicate function name 'flat-collision-probe'/);
    const response = await send('GET', '/api/functions/' + sharedName);
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('app');
    expect((await send('POST', '/api/functions/' + sharedName, {})).status).toBe(405);
  } finally {
    dispose();
  }
});

it('classifies plugin storage hooks correctly without exposing internal hook names over HTTP', async () => {
  const name = 'plugin-hook-classification';
  const events = ['beforeUpload', 'afterUpload', 'beforeDownload', 'beforeDelete', 'afterDelete', 'onMetadataUpdate'] as const;
  const handler = async () => undefined;
  const dispose = await configure({ plugins: [{
    name, pluginApiVersion: 1, config: {},
    hooks: { ...Object.fromEntries(events.map(event => [event, handler])), beforeSignIn: handler },
  }] }, {});
  try {
    for (const event of events) {
      expect(getFunctionsByTrigger('storage', { event })).toContainEqual(expect.objectContaining({
        name: `__hook__/${name}/${event}`,
      }));
    }
    expect(getFunctionsByTrigger('auth', { event: 'beforeSignIn' })).toContainEqual(expect.objectContaining({
      name: `__hook__/${name}/beforeSignIn`,
    }));
    expect((await send('POST', `/api/functions/__hook__/${name}/beforeSignIn`, {})).status).toBe(404);
  } finally {
    dispose();
  }
});
