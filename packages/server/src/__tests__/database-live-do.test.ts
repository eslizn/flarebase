import { expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

async function makeLive(sockets: WebSocket[] = []) {
  const { DatabaseLiveDO } = await import('../durable-objects/database-live-do.js');
  const ctx = { acceptWebSocket: vi.fn(), getWebSockets: () => sockets, getTags: () => [] } as unknown as DurableObjectState;
  const instance = new DatabaseLiveDO(ctx, {
    FLAREBASE_CONFIG: { database: { tables: { posts: { access: { read: true } } } } },
  }) as any;
  instance.ensureRuntimeReady = vi.fn(async () => {});
  return instance;
}

it('restores a primary subscription and ignores a duplicate delivery ID', async () => {
  const ws = {
    send: vi.fn(),
    deserializeAttachment: () => ({
      authenticated: true, userId: 'user', sessionId: 'session', connectionId: 'connection',
      authContext: { id: 'user', sessionId: 'session', role: 'user', meta: {} },
      subscribedChannels: ['dblive:posts'], channelFilters: [], channelOrFilters: [], supportsBatch: true,
    }),
  } as unknown as WebSocket;
  const live = await makeLive([ws]);
  live.ensureLiveSessionAuthority = vi.fn(async () => true);
  const payload = {
    deliveryId: 'delivery-1',
    topic: 'dblive:posts',
    message: { type: 'changes', changes: [{
      type: 'modified', docId: 'post-1', data: { id: 'post-1', title: 'hello' }, timestamp: '2026-03-24T00:00:00.000Z',
    }] },
  };
  const request = () => new Request('http://internal/internal/primary-publish', {
    method: 'POST', body: JSON.stringify(payload),
  });
  await expect((await live.fetch(request())).json()).resolves.toEqual({ ok: true });
  await expect((await live.fetch(request())).json()).resolves.toEqual({ ok: true, duplicate: true });
  expect(ws.send).toHaveBeenCalledOnce();
  expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('post-1'));
});

it('does not dispatch removed Live routes or old WebSocket entrypoints', async () => {
  const live = await makeLive();
  for (const path of ['/internal/event', '/internal/batch-event', '/internal/broadcast']) {
    expect((await live.fetch(new Request('http://internal' + path, { method: 'POST', body: '{}' }))).status).toBe(404);
  }
  expect((await live.fetch(new Request('http://internal/websocket', { headers: { Upgrade: 'websocket' } }))).status).toBe(404);
  expect((await live.fetch(new Request('http://internal/primary/websocket'))).status).toBe(400);
});

it('does not recover a namespaced attachment as an authenticated primary subscription', async () => {
  const ws = {
    send: vi.fn(), close: vi.fn(),
    deserializeAttachment: () => ({
      authenticated: true, userId: 'old', sessionId: 'old-session', connectionId: 'old-socket',
      subscribedChannels: ['dblive:shared:posts'],
    }),
  };
  const live = await makeLive([ws as unknown as WebSocket]);
  await live.webSocketMessage(ws, JSON.stringify({type: 'ping'}));
  expect(ws.send).not.toHaveBeenCalled();
  expect(live.getWSMeta(ws)).toBeNull();
});
