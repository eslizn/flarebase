import { afterEach, describe, expect, it } from 'vitest';
import { FlareBaseError, defineConfig } from '@flarebase/shared';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { adminRoute } from '../routes/admin.js';
import { setConfig } from '../lib/runtime-config.js';
import {
  assertMenuTableAccess,
  buildAdminMenuContext,
  executeAdminMenuAction,
  executeAdminMenuCrud,
  findLiveAdminMenuItem,
  resolveAdminRequestLocale,
} from '../lib/admin-menu-runtime.js';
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
      extensions: { enabled: false, basePath: '/admin/extensions', modules: [] },
      i18n: { locales: ['en', 'zh-CN'], messages: {} },
    });
  });

  it('returns resolved admin.menu items for app and plugin tables including plugin contributions and extensions', async () => {
    setConfig(defineConfig({
      database: { tables: { orders: { schema: { total: { type: 'number' } } } } },
      plugins: [{
        name: 'audit',
        pluginApiVersion: 1,
        config: {},
        tables: { events: { storage: 'do' } },
        adminMenu: [{ kind: 'link', id: 'plugin-docs', label: 'Audit Docs', href: 'https://audit.example.com' }],
      }],
      admin: {
        extensions: { directory: './ext', modules: ['widgets.js'] },
        menu: [
          {
            table: 'orders',
            label: 'Orders',
            section: 'Commerce',
            icon: 'shoppingBag',
            actions: [{ id: 'ping', label: 'Ping', scope: 'page', handler: () => ({ message: 'pong' }) }],
          },
          { table: 'events', tabs: ['records', 'schema'] },
          { kind: 'page', id: 'ops', label: 'Ops', tag: 'ops-board', module: 'widgets.js' },
        ],
      },
      serviceKeys,
    }));
    const app = createApp();
    const res = await app.request('/admin/api/data/schema', { headers }, {} as Env);
    expect(res.status).toBe(200);
    const body = await res.json<{ menu: unknown[]; extensions: unknown }>();
    expect(body.extensions).toEqual({
      enabled: true,
      basePath: '/admin/extensions',
      modules: ['widgets.js'],
    });
    expect(body.menu).toEqual([
      {
        kind: 'table',
        id: 'orders',
        table: 'orders',
        label: 'Orders',
        section: 'Commerce',
        icon: 'shoppingBag',
        tabs: ['records'],
        operations: { create: true, update: true, delete: true, import: true, export: true, duplicate: false },
        actions: [{ id: 'ping', label: 'Ping', scope: 'page', variant: 'default', hasHandler: true }],
      },
      {
        kind: 'table',
        id: 'events',
        table: 'events',
        label: 'events',
        icon: 'tables',
        tabs: ['records', 'schema'],
        operations: { create: true, update: true, delete: true, import: true, export: true, duplicate: false },
      },
      {
        kind: 'page',
        id: 'ops',
        label: 'Ops',
        icon: 'tables',
        tag: 'ops-board',
        module: 'widgets.js',
      },
      {
        kind: 'link',
        id: 'plugin-docs',
        label: 'Audit Docs',
        href: 'https://audit.example.com',
        icon: 'tables',
      },
    ]);
  });

  it('executes page actions, enforces required fields, and rejects disabled operations when ?menu= is supplied', async () => {
    setConfig(defineConfig({
      database: { tables: { orders: { schema: { status: { type: 'string' } } } } },
      admin: {
        menu: [
          {
            table: 'orders',
            operations: { create: false, delete: false },
            actions: [
              {
                id: 'sync',
                label: 'Sync',
                scope: 'page',
                fields: [{ name: 'reason', type: 'text', required: true }],
                handler: (ctx) => ({
                  message: `Synced: ${String(ctx.input.reason)}`,
                  data: { menuId: ctx.menuId, table: ctx.table },
                }),
              },
            ],
            handlers: {
              list: () => ({
                items: [{ id: 'custom-1', status: 'paid' }],
                total: 1,
              }),
            },
          },
        ],
      },
      serviceKeys,
    }));
    const app = createApp();
    const mockCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

    const missingField = await app.request(
      '/admin/api/data/menu/orders/actions/sync',
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ input: {} }) },
      {} as Env,
      mockCtx,
    );
    expect(missingField.status).toBe(400);

    const okAction = await app.request(
      '/admin/api/data/menu/orders/actions/sync',
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ input: { reason: 'manual' } }) },
      {} as Env,
      mockCtx,
    );
    expect(okAction.status).toBe(200);
    await expect(okAction.json()).resolves.toEqual({
      ok: true,
      message: 'Synced: manual',
      refresh: true,
      data: { menuId: 'orders', table: 'orders' },
    });

    const missingAction = await app.request(
      '/admin/api/data/menu/orders/actions/unknown',
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
      {} as Env,
      mockCtx,
    );
    expect(missingAction.status).toBe(404);

    const disabledCreate = await app.request(
      '/admin/api/data/tables/orders/records?menu=orders',
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'new' }) },
      {} as Env,
      mockCtx,
    );
    expect(disabledCreate.status).toBe(403);

    const disabledDelete = await app.request(
      '/admin/api/data/tables/orders/records/ord-1?menu=orders',
      { method: 'DELETE', headers },
      {} as Env,
      mockCtx,
    );
    expect(disabledDelete.status).toBe(403);

    const customList = await app.request(
      '/admin/api/data/tables/orders/records?menu=orders',
      { headers },
      {} as Env,
      mockCtx,
    );
    expect(customList.status).toBe(200);
    await expect(customList.json()).resolves.toEqual({
      items: [{ id: 'custom-1', status: 'paid' }],
      total: 1,
    });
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

  it('directly validates admin-menu-runtime helper exports', async () => {
    const cfg = defineConfig({
      database: { tables: { orders: { schema: { status: { type: 'string' } } } } },
      admin: {
        menu: [
          {
            id: 'orders-queue',
            table: 'orders',
            operations: { delete: false },
            actions: [{ id: 'noop', label: 'Noop', scope: 'page', handler: () => ({ ok: true, message: 'done' }) }],
          },
        ],
      },
      serviceKeys,
    });
    setConfig(cfg);

    expect(findLiveAdminMenuItem(cfg, 'missing')).toBeNull();
    const matched = findLiveAdminMenuItem(cfg, 'orders-queue');
    expect(matched?.resolved.kind).toBe('table');

    expect(() => assertMenuTableAccess(cfg, 'orders-queue', 'other', 'list')).toThrow(FlareBaseError);
    expect(() => assertMenuTableAccess(cfg, 'orders-queue', 'orders', 'delete')).toThrow(FlareBaseError);
    expect(assertMenuTableAccess(cfg, 'orders-queue', 'orders', 'list').resolved.id).toBe('orders-queue');

    const mockExecCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const probeApp = new OpenAPIHono<HonoEnv>();
    probeApp.get('/ctx', (c) => {
      const ctx = buildAdminMenuContext(c, cfg, 'orders-queue', 'orders');
      return c.json({ menuId: ctx.menuId, table: ctx.table, adminId: ctx.adminUser.id });
    });
    probeApp.get('/crud', (c) => executeAdminMenuCrud(c, 'orders', 'list', async () => c.json({ items: [{ id: '1' }], total: 1 })));
    probeApp.post('/act', (c) => executeAdminMenuAction(c, 'orders-queue', 'noop', { input: {} }));

    const ctxRes = await probeApp.request('/ctx', {}, {} as Env, mockExecCtx);
    expect(ctxRes.status).toBe(200);
    await expect(ctxRes.json()).resolves.toEqual({ menuId: 'orders-queue', table: 'orders', adminId: null });

    const crudRes = await probeApp.request('/crud?menu=orders-queue', {}, {} as Env, mockExecCtx);
    expect(crudRes.status).toBe(200);
    await expect(crudRes.json()).resolves.toEqual({ items: [{ id: '1' }], total: 1 });

    const actRes = await probeApp.request('/act', { method: 'POST' }, {} as Env, mockExecCtx);
    expect(actRes.status).toBe(200);
    await expect(actRes.json()).resolves.toEqual({ ok: true, message: 'done', refresh: true });
  });

  it('resolves request locale and localizes action validation errors and result messages', async () => {
    const cfg = defineConfig({
      database: { tables: { orders: { schema: { status: { type: 'string' } } } } },
      admin: {
        i18n: {
          defaultLocale: 'en',
          messages: {
            'zh-CN': { 'orders.title': '订单管理' },
          },
        },
        menu: [
          {
            id: 'orders-i18n',
            table: 'orders',
            label: { en: 'Orders', 'zh-CN': '订单' },
            actions: [
              {
                id: 'review',
                label: { en: 'Review', 'zh-CN': '审核' },
                scope: 'page',
                fields: [{ name: 'reason', label: { en: 'Reason', 'zh-CN': '审核原因' }, required: true }],
                handler: (ctx) => ({ message: { en: `Reviewed (${ctx.locale})`, 'zh-CN': `已审核 (${ctx.locale})` } }),
              },
            ],
          },
        ],
      },
      serviceKeys,
    });
    setConfig(cfg);

    const mockExecCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const probeApp = new OpenAPIHono<HonoEnv>();
    probeApp.onError((error) => error instanceof FlareBaseError
      ? new Response(JSON.stringify({ code: error.status, message: error.message }), {
        status: error.status, headers: { 'Content-Type': 'application/json' },
      }) : new Response('Unexpected error', { status: 500 }));
    probeApp.get('/locale', (c) => c.json({ locale: resolveAdminRequestLocale(c, cfg) }));
    probeApp.post('/act', async (c) => {
      const body = await c.req.json<{ input?: Record<string, unknown> }>();
      return executeAdminMenuAction(c, 'orders-i18n', 'review', body);
    });

    const schemaApp = createApp();
    const schemaRes = await schemaApp.request('/admin/api/data/schema', { headers }, {} as Env);
    const schemaBody = await schemaRes.json<{ i18n: unknown; menu: Array<{ label: unknown }> }>();
    expect(schemaBody.i18n).toEqual({
      defaultLocale: 'en',
      locales: ['en', 'zh-CN'],
      messages: { 'zh-CN': { 'orders.title': '订单管理' } },
    });
    expect(schemaBody.menu[0].label).toEqual({ en: 'Orders', 'zh-CN': '订单' });

    await expect((await probeApp.request('/locale', { headers: { 'X-FlareBase-Locale': 'zh-CN' } }, {} as Env, mockExecCtx)).json())
      .resolves.toEqual({ locale: 'zh-CN' });
    await expect((await probeApp.request('/locale', { headers: { 'Accept-Language': 'ja-JP,en;q=0.8' } }, {} as Env, mockExecCtx)).json())
      .resolves.toEqual({ locale: 'ja-JP' });
    await expect((await probeApp.request('/locale', {}, {} as Env, mockExecCtx)).json())
      .resolves.toEqual({ locale: 'en' });

    const errRes = await probeApp.request('/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Locale': 'zh-CN' },
      body: JSON.stringify({ input: {} }),
    }, {} as Env, mockExecCtx);
    expect(errRes.status).toBe(400);
    await expect(errRes.json()).resolves.toMatchObject({ message: "Field '审核原因' is required." });

    const okRes = await probeApp.request('/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Locale': 'zh-CN' },
      body: JSON.stringify({ input: { reason: 'ok' } }),
    }, {} as Env, mockExecCtx);
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toEqual({ ok: true, message: '已审核 (zh-CN)', refresh: true });
  });

  it('resolves $t: and bare custom keys from admin.i18n.messages in executeAdminMenuAction', async () => {
    const cfg = defineConfig({
      database: { tables: { orders: { schema: { status: { type: 'string' } } } } },
      admin: {
        i18n: {
          defaultLocale: 'en',
          messages: {
            en: {
              'orders.noteLabel': 'Approval Note',
              'orders.doneMsg': 'Done from dict',
            },
            'zh-CN': {
              'orders.noteLabel': '审批备注',
              'orders.doneMsg': '词典返回完成',
            },
          },
        },
        menu: [
          {
            id: 'orders-dict',
            table: 'orders',
            label: '$t:orders.noteLabel',
            actions: [
              {
                id: 'prefixed',
                label: 'Prefixed',
                scope: 'page',
                fields: [{ name: 'note', label: '$t:orders.noteLabel', required: true }],
                handler: () => ({ message: '$t:orders.doneMsg' }),
              },
              {
                id: 'bare',
                label: 'Bare',
                scope: 'page',
                fields: [{ name: 'note', label: 'orders.noteLabel', required: true }],
                handler: () => ({ message: 'orders.doneMsg' }),
              },
            ],
          },
        ],
      },
      serviceKeys,
    });
    setConfig(cfg);

    const mockExecCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const probeApp = new OpenAPIHono<HonoEnv>();
    probeApp.onError((error) => error instanceof FlareBaseError
      ? new Response(JSON.stringify({ code: error.status, message: error.message }), {
        status: error.status, headers: { 'Content-Type': 'application/json' },
      }) : new Response('Unexpected error', { status: 500 }));
    probeApp.post('/act/:actionId', async (c) => {
      const body = await c.req.json<{ input?: Record<string, unknown> }>();
      return executeAdminMenuAction(c, 'orders-dict', c.req.param('actionId'), body);
    });

    const prefixedErr = await probeApp.request('/act/prefixed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Locale': 'zh-CN' },
      body: JSON.stringify({ input: {} }),
    }, {} as Env, mockExecCtx);
    expect(prefixedErr.status).toBe(400);
    await expect(prefixedErr.json()).resolves.toMatchObject({ message: "Field '审批备注' is required." });

    const bareErr = await probeApp.request('/act/bare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Locale': 'zh-CN' },
      body: JSON.stringify({ input: {} }),
    }, {} as Env, mockExecCtx);
    expect(bareErr.status).toBe(400);
    await expect(bareErr.json()).resolves.toMatchObject({ message: "Field '审批备注' is required." });

    const prefixedOk = await probeApp.request('/act/prefixed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Locale': 'zh-CN' },
      body: JSON.stringify({ input: { note: 'ok' } }),
    }, {} as Env, mockExecCtx);
    expect(prefixedOk.status).toBe(200);
    await expect(prefixedOk.json()).resolves.toEqual({ ok: true, message: '词典返回完成', refresh: true });

    const bareOk = await probeApp.request('/act/bare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Locale': 'en' },
      body: JSON.stringify({ input: { note: 'ok' } }),
    }, {} as Env, mockExecCtx);
    expect(bareOk.status).toBe(200);
    await expect(bareOk.json()).resolves.toEqual({ ok: true, message: 'Done from dict', refresh: true });
  });
});
