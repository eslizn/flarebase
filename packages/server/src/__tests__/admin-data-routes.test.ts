import { afterEach, describe, expect, it } from 'vitest';
import { FlareBaseError, defineConfig } from '@flarebase/shared';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { adminRoute } from '../routes/admin.js';
import { setConfig } from '../lib/runtime-config.js';
import type { Env } from '../types.js';

const headers = { 'X-FlareBase-Service-Key': 'sk-root' };
const serviceKeys = {
  keys: [{ kid: 'root', tier: 'root' as const, secretSource: 'inline' as const, scopes: ['*'], inlineSecret: 'sk-root' }],
};

function createApp() {
  const app = new OpenAPIHono<HonoEnv>();
  app.onError((error) => error instanceof FlareBaseError
    ? new Response(JSON.stringify({ code: error.status, message: error.message }), {
      status: error.status, headers: { 'Content-Type': 'application/json' },
    }) : new Response('Unexpected error', { status: 500 }));
  app.route('/admin/api', adminRoute);
  return app;
}

describe('admin data routes', () => {
  afterEach(() => setConfig({}));

  it('uses the same flat catalog for D1 and plugin DO tables in list and schema', async () => {
    setConfig(defineConfig({
      database: { tables: { posts: { schema: { title: { type: 'string' } }, fts: ['title'] } } },
      plugins: [{ name: 'audit', pluginApiVersion: 1, config: {}, tables: { events: { storage: 'do' } } }],
      serviceKeys,
    }));
    const app = createApp();
    const [list, schema] = await Promise.all([
      app.request('/admin/api/data/tables', { headers }, {} as Env),
      app.request('/admin/api/data/schema', { headers }, {} as Env),
    ]);
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toEqual({ tables: [
      { name: 'posts', fieldCount: 1, storage: 'd1' },
      { name: 'events', fieldCount: 0, storage: 'do' },
    ] });
    expect(schema.status).toBe(200);
    await expect(schema.json()).resolves.toEqual({
      schema: {
        posts: { fields: { title: { type: 'string' } }, storage: 'd1', indexes: [], fts: ['title'] },
        events: { fields: {}, storage: 'do', indexes: [], fts: [], managedByPlugin: true, pluginName: 'audit' },
      },
      menu: [],
    });
  });

  it('returns resolved admin.menu items for app and plugin tables', async () => {
    setConfig(defineConfig({
      database: { tables: { orders: { schema: { total: { type: 'number' } } } } },
      plugins: [{ name: 'audit', pluginApiVersion: 1, config: {}, tables: { events: { storage: 'do' } } }],
      admin: {
        menu: [
          { table: 'orders', label: 'Orders', section: 'Commerce', icon: 'shoppingBag' },
          { table: 'events', tabs: ['records', 'schema'] },
        ],
      },
      serviceKeys,
    }));
    const app = createApp();
    const res = await app.request('/admin/api/data/schema', { headers }, {} as Env);
    expect(res.status).toBe(200);
    const body = await res.json<{ menu: unknown[] }>();
    expect(body.menu).toEqual([
      { table: 'orders', label: 'Orders', section: 'Commerce', icon: 'shoppingBag', tabs: ['records'] },
      { table: 'events', label: 'events', icon: 'tables', tabs: ['records', 'schema'] },
    ]);
  });

  it.each(['instance', 'instanceId', 'dbKey', 'namespace'])('rejects removed database query selector %s', async (selector) => {
    setConfig(defineConfig({ database: { tables: { posts: {} } }, serviceKeys }));
    const app = createApp();
    const response = await app.request(`/admin/api/data/tables/posts/records?${selector}=`, { headers }, {} as Env);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ message: expect.stringContaining(selector) });
  });

  it('does not fall back to an old namespace when no primary table is configured', async () => {
    setConfig(defineConfig({ database: { tables: { unrelated: {} } }, serviceKeys }));
    const app = createApp();
    const response = await app.request('/admin/api/data/tables/posts/records', { headers }, {} as Env);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ message: expect.stringContaining('posts') });
  });

  it('does not dispatch retired SQL, backup, export, or namespace discovery for authenticated admins', async () => {
    setConfig(defineConfig({ serviceKeys }));
    const app = createApp();
    for (const [method, path] of [
      ['POST', '/admin/api/data/sql'],
      ['GET', '/admin/api/data/tables/posts/export'],
      ['POST', '/admin/api/backup/restore-storage'],
      ['GET', '/admin/api/data/namespaces/shared/instances'],
    ]) {
      expect((await app.request(path, { method, headers }, {} as Env)).status).toBe(404);
    }
  });
});
