import { TableRef } from '@flarebase/core';
import type { AuthRecords } from '../lib/cloudflare/database/auth-record-types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFunctionContext, buildFunctionStorageProxy, getWorkerUrl } from '../lib/functions.js';
import type { Env } from '../types.js';
import { getObjectStorage } from '../lib/worker-storage.js';

describe('buildFunctionStorageProxy object identity', () => {
  it('exposes the R2 etag from both get and head', async () => {
    const body = new ReadableStream();
    const object = {
      key: 'uploads/report.pdf',
      body,
      size: 42,
      etag: 'etag-report-v2',
      httpMetadata: { contentType: 'application/pdf' },
      customMetadata: { source: 'signed-upload' },
    };
    const r2 = {
      get: vi.fn().mockResolvedValue(object),
      head: vi.fn().mockResolvedValue(object),
    } as unknown as R2Bucket;
    const storage = buildFunctionStorageProxy(getObjectStorage({ STORAGE: r2 }), 'uploads', {} as Env);

    await expect(storage.get('report.pdf')).resolves.toMatchObject({
      body,
      size: 42,
      contentType: 'application/pdf',
      etag: 'etag-report-v2',
      customMetadata: { source: 'signed-upload' },
    });
    await expect(storage.head('report.pdf')).resolves.toEqual({
      key: 'report.pdf',
      size: 42,
      contentType: 'application/pdf',
      etag: 'etag-report-v2',
      customMetadata: { source: 'signed-upload' },
    });
    expect(r2.get).toHaveBeenCalledWith('uploads/report.pdf');
    expect(r2.head).toHaveBeenCalledWith('uploads/report.pdf');
  });

  it('exposes a bucket-scoped multipart lifecycle to app functions', async () => {
    const uploadPart = vi.fn().mockResolvedValue({ partNumber: 2, etag: 'part-etag-2' });
    const complete = vi.fn().mockResolvedValue({
      key: 'files/workspaces/ws1/upload.bin',
      size: 7,
      etag: 'final-etag',
      httpMetadata: { contentType: 'application/octet-stream' },
    });
    const abort = vi.fn().mockResolvedValue(undefined);
    const r2 = {
      createMultipartUpload: vi.fn().mockResolvedValue({ uploadId: 'r2-upload-1' }),
      resumeMultipartUpload: vi.fn(() => ({ uploadPart, complete, abort })),
    } as unknown as R2Bucket;
    const storage = buildFunctionStorageProxy(getObjectStorage({ STORAGE: r2 }), 'files', {} as Env);

    await expect(storage.createMultipartUpload('workspaces/ws1/upload.bin', {
      contentType: 'application/octet-stream',
    })).resolves.toEqual({ uploadId: 'r2-upload-1', key: 'workspaces/ws1/upload.bin' });
    await expect(storage.uploadMultipartPart(
      'workspaces/ws1/upload.bin', 'r2-upload-1', 2, new ArrayBuffer(7),
    )).resolves.toEqual({ partNumber: 2, etag: 'part-etag-2' });
    await expect(storage.completeMultipartUpload(
      'workspaces/ws1/upload.bin', 'r2-upload-1', [{ partNumber: 2, etag: 'part-etag-2' }],
    )).resolves.toEqual({
      key: 'workspaces/ws1/upload.bin',
      size: 7,
      etag: 'final-etag',
      contentType: 'application/octet-stream',
    });
    await storage.abortMultipartUpload('workspaces/ws1/upload.bin', 'r2-upload-1');

    expect(r2.createMultipartUpload).toHaveBeenCalledWith('files/workspaces/ws1/upload.bin', {
      httpMetadata: { contentType: 'application/octet-stream' },
      customMetadata: undefined,
    });
    expect(r2.resumeMultipartUpload).toHaveBeenCalledWith(
      'files/workspaces/ws1/upload.bin', 'r2-upload-1',
    );
    expect(abort).toHaveBeenCalledOnce();
  });

  it('refuses to create an unversioned signed URL for a missing object', async () => {
    const r2 = {
      head: vi.fn().mockResolvedValue(null),
    } as unknown as R2Bucket;
    const storage = buildFunctionStorageProxy(getObjectStorage({ STORAGE: r2 }), 'uploads', {
      JWT_USER_SECRET: 'signed-url-secret',
    } as Env);

    await expect(storage.getSignedUrl('missing.pdf')).rejects.toThrow(
      "Cannot create a signed download URL for missing object 'missing.pdf'.",
    );
  });

  it('uses the Cloudflare request origin and encodes the whole storage key', async () => {
    const object = {
      key: 'default/folder/report ?#1.pdf',
      size: 42,
      etag: 'etag-report-v2',
      uploaded: new Date('2026-07-11T00:00:00Z'),
      httpMetadata: { contentType: 'application/pdf' },
    } as unknown as R2Object;
    const env = {
      FLAREBASE_RUNTIME_MODE: 'cloudflare',
      JWT_USER_SECRET: 'signed-url-secret',
      STORAGE: { head: vi.fn().mockResolvedValue(object) } as unknown as R2Bucket,
    } as unknown as Env;
    const ctx = buildFunctionContext({
      request: new Request('https://files.example.com/api/functions/share', {
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'ignored.example.com',
        },
      }),
      auth: null,
      config: {},
      env,
    });

    const signed = new URL(await ctx.storage!.getSignedUrl('folder/report ?#1.pdf'));
    expect(signed.origin).toBe('https://files.example.com');
    expect(signed.pathname).toBe('/api/storage/default/folder%2Freport%20%3F%231.pdf');
    expect(signed.searchParams.get('token')).toMatch(/^v2\./);
  });
});

describe('buildFunctionContext', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes worker environment values to app functions', async () => {
    const env = {
      NOTION_IMPORT_SECRET: 'test-secret',
      CUSTOM_BINDING: { id: 'binding' },
    };

    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/feed-summary'),
      auth: null,
      config: {
        database: { tables: {} },
      },
      env: env as never,
    });

    expect(ctx.env?.NOTION_IMPORT_SECRET).toBe('test-secret');
    expect(ctx.env?.CUSTOM_BINDING).toBe(env.CUSTOM_BINDING);
  });

  it('exposes HTTP background work through ExecutionContext.waitUntil', async () => {
    const waitUntil = vi.fn();
    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/background-job'),
      auth: null,
      config: { database: { tables: {} } },
      executionCtx: { waitUntil } as unknown as ExecutionContext,
    });
    const task = Promise.resolve('done');

    ctx.waitUntil(task);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledWith(task);
  });

  it('has no namespaced database surface or HTTP/DO fallback', async () => {
    const fetch = vi.fn();
    const idFromName = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/primary'),
      auth: null,
      config: { database: { tables: { posts: {} } } },
      env: { DATABASE: { idFromName } } as never,
      workerUrl: 'http://internal',
      serviceKey: 'test-only',
    });
    expect(ctx).not.toHaveProperty('db');
    expect(ctx.admin).not.toHaveProperty('db');
    expect(ctx.admin.table('posts')).not.toHaveProperty('transact');
    expect(TableRef.prototype).not.toHaveProperty('searchRelated');
    await expect(ctx.admin.table('posts').getList()).rejects.toMatchObject({
      status: 500,
      message: expect.stringContaining('requires the DB binding'),
    });
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('exposes the configured email provider to app functions', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ messageId: 'msg_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/send-invite'),
      auth: null,
      config: {
        email: {
          provider: 'cloudflare',
          from: 'noreply@example.com',
        },
      },
      env: {
        FLAREBASE_EMAIL_API_URL: 'http://mail.local',
      } as never,
    });

    expect(ctx.email).toBeDefined();
    expect((ctx.email as unknown as { supportsIdempotency?: boolean }).supportsIdempotency).toBe(true);
    const message = {
      to: 'member@example.com',
      subject: 'Workspace invite',
      html: '<p>Join the workspace</p>',
      idempotencyKey: 'workspace-invite-synthetic',
    };
    await expect(
      ctx.email?.send(message),
    ).resolves.toEqual({ success: true, messageId: 'msg_1' });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://mail.local/send',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'Idempotency-Key': 'workspace-invite-synthetic',
        }),
        body: JSON.stringify({
          from: 'noreply@example.com',
          to: 'member@example.com',
          subject: 'Workspace invite',
          html: '<p>Join the workspace</p>',
        }),
      }),
    );
  });

  it.each([
    ['empty', '   ', 'email.send() idempotencyKey must not be empty.'],
    ['oversized', 'x'.repeat(257), 'email.send() idempotencyKey must be at most 256 characters.'],
  ])('rejects an %s function email idempotency key before the provider call', async (
    _variant,
    idempotencyKey,
    expectedMessage,
  ) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/send-invite'),
      auth: null,
      config: {
        email: { provider: 'resend', apiKey: 're_key', from: 'noreply@example.com' },
      },
    });
    const message = {
      to: 'member@example.com',
      subject: 'Workspace invite',
      text: 'Join the workspace',
      idempotencyKey,
    };

    await expect(ctx.email?.send(message)).rejects.toThrow(expectedMessage);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('omits the email sender when no provider is configured', () => {
    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/no-email'),
      auth: null,
      config: {},
    });

    expect(ctx.email).toBeUndefined();
  });

  it('uses typed auth records without a native D1 binding or an HTTP relay', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const ensureAuthSchema = vi.fn().mockResolvedValue(undefined);
    const listUsers = vi.fn().mockResolvedValue({ users: [{ id: 'fixture-user' }], total: 2 });
    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/list-users'),
      auth: null,
      config: {},
      authRecords: { ensureAuthSchema, listUsers } as unknown as AuthRecords,
    });
    await expect(ctx.admin.auth.listUsers({ limit: 1 })).resolves.toMatchObject({
      users: [{ id: 'fixture-user' }], cursor: '1',
    });
    expect(ensureAuthSchema).toHaveBeenCalledTimes(1);
    expect(listUsers).toHaveBeenCalledWith(1, 0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ limit: 0 }, 100, 0],
    [{ limit: 5000, cursor: '-5' }, 1000, 0],
  ] as const)('normalizes local user pagination like the HTTP API: %j', async (options, limit, offset) => {
    const listUsers = vi.fn().mockResolvedValue({ users: [], total: 1500 });
    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/list-users'),
      auth: null,
      config: {},
      authRecords: { ensureAuthSchema: vi.fn(), listUsers } as unknown as AuthRecords,
    });
    expect((await ctx.admin.auth.listUsers(options)).cursor).toBe(String(offset + limit));
    expect(listUsers).toHaveBeenCalledWith(limit, offset);
  });

  it('routes admin.kv through the configured KV binding when env is available', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const kvBinding = {
      get: vi.fn().mockResolvedValue('value-1'),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue({
        keys: [{ name: 'debug:key' }],
        list_complete: true,
        cursor: '',
      }),
    };

    const ctx = buildFunctionContext({
      request: new Request('http://localhost/api/functions/feed-summary'),
      auth: null,
      config: {
        kv: {
          lab: { binding: 'KV' },
        },
      },
      env: { KV: kvBinding } as never,
      workerUrl: 'http://localhost:8787',
      serviceKey: 'sk-test',
    });

    await ctx.admin.kv('lab').set('debug:key', 'value-1', { ttl: 3600 });
    const value = await ctx.admin.kv('lab').get('debug:key');
    const listed = await ctx.admin.kv('lab').list({ prefix: 'debug:' });
    await ctx.admin.kv('lab').delete('debug:key');

    expect(value).toBe('value-1');
    expect(listed.keys).toEqual(['debug:key']);
    expect(kvBinding.put).toHaveBeenCalledWith('debug:key', 'value-1', { expirationTtl: 3600 });
    expect(kvBinding.delete).toHaveBeenCalledWith('debug:key');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exposes primary D1 and SQL helpers without retired multi-DB aliases', () => {
    const ctxWithoutDb = buildFunctionContext({
      request: new Request('http://localhost/api/functions/check-admin'),
      auth: null,
      config: { database: { tables: {} } },
    });
    for (const method of ['db', 'sqlProviderAware', 'sqlWithDirectD1Access']) {
      expect(ctxWithoutDb.admin).not.toHaveProperty(method);
    }
    expect(ctxWithoutDb.admin.table('notes')).not.toHaveProperty('sql');
    expect(ctxWithoutDb.admin.table).toBeTypeOf('function');
    expect(ctxWithoutDb.admin.sql.query).toBeTypeOf('function');
    expect(ctxWithoutDb.admin.sql.first).toBeTypeOf('function');
    expect(ctxWithoutDb.admin.sql.run).toBeTypeOf('function');
    expect(ctxWithoutDb.admin.sql.batch).toBeTypeOf('function');
    expect(() => ctxWithoutDb.admin.d1).toThrow(/Primary D1 database binding \(DB\) is not available/);

    const dbStub = { prepare: vi.fn(), batch: vi.fn(), exec: vi.fn() } as unknown as D1Database;
    const ctxWithDb = buildFunctionContext({
      request: new Request('http://localhost/api/functions/check-admin'),
      auth: null,
      config: { database: { tables: {} } },
      env: { DB: dbStub } as Env,
    });
    expect(ctxWithDb.admin.d1).toBe(dbStub);
  });

  it('prefers FLAREBASE_INTERNAL_WORKER_URL for internal self-calls', () => {
    expect(
      getWorkerUrl('http://localhost:9787/api/functions/lab/bootstrap', {
        FLAREBASE_INTERNAL_WORKER_URL: 'http://127.0.0.1:8787/',
      }),
    ).toBe('http://127.0.0.1:8787');
  });
});
