import { expect, it, vi } from 'vitest';
import { DatabaseLiveClient as WebLive } from '../packages/web/src/database-live.js';
import { DatabaseLiveClient as NativeLive } from '../../react-native/src/database-live.js';

it.each([['Web', WebLive], ['React Native', NativeLive]] as const)(
  '%s keeps distinct predicates on independently filtered connections', async (_name, Client) => {
    const sockets: Socket[] = [];
    class Socket {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      closed = false;
      frames: Record<string, unknown>[] = [];
      constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()); }
      send(raw: string) {
        const frame = JSON.parse(raw);
        this.frames.push(frame);
        if (frame.type === 'auth') queueMicrotask(() => this.receive({ type: 'auth_success' }));
      }
      close() { this.closed = true; }
      receive(msg: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    }
    vi.stubGlobal('WebSocket', Socket);
    const manager = { onAuthStateChange: () => () => {}, getAccessToken: () => 'test-token', getCurrentUser: () => ({ id: 'u' }) };
    const client = new Client('http://example.test', manager as never);
    const channel = 'dblive:posts';
    const draft = [['status', '==', 'draft']];
    const published = [['status', '==', 'published']];
    const first = vi.fn(), second = vi.fn(), third = vi.fn();
    try {
      const a = client.onSnapshot(channel, first, undefined, draft);
      const b = client.onSnapshot(channel, second, undefined, undefined, published);
      const c = client.onSnapshot(channel, third, undefined, undefined, published);
      const subscriptions = (s: Socket) => s.frames.filter(f => f.type === 'subscribe');
      await vi.waitFor(() => expect(sockets.map(subscriptions)).toEqual([
        [{ type: 'subscribe', channel, filters: draft }],
        [{ type: 'subscribe', channel, orFilters: published }],
      ]));
      sockets[1].receive({ type: 'FILTER_RESYNC' });
      expect(subscriptions(sockets[1]).at(-1)).toEqual({ type: 'subscribe', channel, orFilters: published });
      const event = { type: 'db_change', channel, changeType: 'added', docId: 'p', data: { status: 'published' } };
      sockets[1].receive(event);
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledOnce();
      expect(third).toHaveBeenCalledOnce();
      b(); b();
      expect(sockets[1].closed).toBe(false);
      c();
      expect(sockets[1].closed).toBe(true);
      sockets[0].receive({ ...event, data: { status: 'draft' } });
      expect(first).toHaveBeenCalledOnce();
      a();
    } finally { client.disconnect(); vi.unstubAllGlobals(); }
  },
);
