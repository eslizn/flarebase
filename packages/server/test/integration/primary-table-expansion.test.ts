import { env, SELF } from 'cloudflare:test';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';

const origin = 'http://localhost';
const source = '/api/db/tables/expand_articles';
const target = '/api/db/tables/expand_categories';
const root = { 'X-FlareBase-Service-Key': env.SERVICE_KEY as string };
const sourceKey = { Authorization: 'Bearer jb_exp-source_fixture' };
const bothKey = { Authorization: 'Bearer jb_exp-both_fixture' };
const prior = () => parseConfig();
let restore: () => void;
let ownerHeaders: Record<string, string>;

const send = (method: string, path: string, headers?: Record<string, string>, body?: unknown) =>
  SELF.fetch(origin + path, { method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body) });

beforeAll(async () => {
  await send('GET', '/api/health');
  const config = prior();
  restore = () => setConfig(config);
  setConfig({
    release: true,
    serviceKeys: { keys: [
      { kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'SERVICE_KEY' },
      { kid: 'exp-source', tier: 'scoped', scopes: ['db:table:expand_articles:read'], secretSource: 'inline', inlineSecret: 'jb_exp-source_fixture' },
      { kid: 'exp-both', tier: 'scoped', scopes: ['db:table:expand_articles:read', 'db:table:expand_categories:read'], secretSource: 'inline', inlineSecret: 'jb_exp-both_fixture' },
    ] },
    database: { tables: {
      expand_articles: {
        schema: {
          title: { type: 'string' },
          public: { type: 'boolean' },
          categoryId: { type: 'string', references: 'expand_categories' },
          categorySlug: { type: 'string', references: { table: 'expand_categories', column: 'slug' } },
          accountRef: { type: 'string', references: '_users' },
        },
        access: { read: (_auth, article) => article?.public === true },
        handlers: { hooks: { onEnrich: (_auth, row) => {
          row.categoryId = 'visible';
          return { enriched: true };
        } } },
      },
    } },
    plugins: [{
      name: 'expand-test-plugin', version: '1.0.0', pluginApiVersion: 1, tables: { expand_categories: {
        schema: { slug: { type: 'string', unique: true }, label: { type: 'string' }, owner: { type: 'string' }, visible: { type: 'boolean' } },
        access: { read: (auth, category) => category?.visible === true || (!!auth && auth.id === category?.owner) },
      } },
    }],
  });
  const signup = await send('POST', '/api/auth/signup', {}, {
    email: 'expand-' + crypto.randomUUID() + '@example.com', password: 'ExpansionFixture123!',
  });
  expect(signup.status).toBe(201);
  const credentials = await signup.json<{ user: { id: string }; accessToken: string }>();
  ownerHeaders = { Authorization: 'Bearer ' + credentials.accessToken };
  const seed = await send('POST', target + '/batch', root, { inserts: [
    { id: 'visible', slug: 'shown', label: 'Visible', visible: true },
    { id: 'private', slug: 'hidden', label: 'Private', visible: false, owner: credentials.user.id },
  ] });
  expect(seed.status).toBe(200);
  expect((await send('POST', source + '/batch', root, { inserts: [
    { id: 'a', title: 'Expansion alpha', public: true, categoryId: 'visible', categorySlug: 'shown' },
    { id: 'b', title: 'Expansion beta', public: true, categoryId: 'private', categorySlug: 'hidden', accountRef: credentials.user.id },
    { id: 'c', title: 'Expansion gamma', public: true },
    { id: 'd', title: 'Expansion delta', public: false, categoryId: 'visible' },
  ] })).status).toBe(200);
});
afterAll(() => restore?.());

it('expands declared plugin references by id or unique field after source rules and before projection', async () => {
  let res = await send('GET', source + '/a?expand=categoryId,categorySlug&fields=id,categoryId,categorySlug');
  expect(res.status).toBe(200);
  await expect(res.json()).resolves.toEqual({
    id: 'a',
    categoryId: expect.objectContaining({ id: 'visible', visible: true, label: 'Visible' }),
    categorySlug: expect.objectContaining({ id: 'visible', slug: 'shown' }),
  });
  res = await send('GET', source + '?expand=categoryId&fields=id,categoryId&includeTotal=true');
  expect(res.status).toBe(200);
  await expect(res.json()).resolves.toMatchObject({ total: 3, items: [
    { id: 'a', categoryId: { id: 'visible' } }, { id: 'b', categoryId: null }, { id: 'c', categoryId: null },
  ] });
  expect((await send('GET', source + '/d?expand=categoryId')).status).toBe(403);
  expect((await send('GET', source + '/a?expand=title')).status).toBe(400);
  expect((await send('GET', source + '/a?expand=categoryId&expand=accountRef')).status).toBe(400);
  expect((await send('GET', source + '/a?expand=categoryId.label')).status).toBe(400);
  expect((await send('GET', source + '/a?expand=')).status).toBe(200);
});

it('uses the same target row rule and separately requires the target scope for Service Keys', async () => {
  const path = source + '/b?expand=categoryId,accountRef';
  for (const headers of [{}, sourceKey, ownerHeaders, bothKey, root]) {
    const res = await send('GET', path, headers);
    expect(res.status).toBe(200);
    const expected = headers === ownerHeaders || headers === bothKey || headers === root
      ? { id: 'private', label: 'Private' } : null;
    await expect(res.json()).resolves.toMatchObject({ categoryId: expected, accountRef: null });
  }
  await expect((await send('GET', source + '/a?expand=categoryId', sourceKey)).json()).resolves.toMatchObject({ categoryId: null });
  expect((await send('GET', '/api/db/tables/_users', root)).status).toBe(404);
});

it('keeps list/search membership and byte accounting based on the source and expands only projected fields', async () => {
  const response = await send('GET', source + '/search?search=Expansion&expand=categoryId&fields=id,categoryId&maxResponseBytes=1024');
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(JSON.parse(text)).toMatchObject({
    items: [{ id: 'a', categoryId: { label: 'Visible' } }, { id: 'b', categoryId: null }, { id: 'c', categoryId: null }],
    returnedBytes: new TextEncoder().encode(text).byteLength,
  });
  const projected = await send('GET', source + '/a?expand=categoryId&fields=id');
  await expect(projected.json()).resolves.toEqual({ id: 'a' });
});
