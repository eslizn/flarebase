import { describe, expect, it, vi } from 'vitest';
import {
  emitFlatLiveChanges,
  parseFlatLiveChannel,
  publishFlatLiveBroadcast,
} from '../lib/database-live-emitter.js';

describe('flat Live publications', () => {
  it('parses exact table, document and custom topics without namespace decoding', () => {
    expect(parseFlatLiveChannel('dblive:posts')).toEqual({ kind: 'records', table: 'posts' });
    expect(parseFlatLiveChannel('dblive:posts:id')).toEqual({ kind: 'records', table: 'posts', docId: 'id' });
    expect(parseFlatLiveChannel('dblive:$presence:lobby')).toEqual({ kind: 'presence', name: 'lobby' });
    expect(parseFlatLiveChannel('dblive:$broadcast:news')).toEqual({ kind: 'broadcast', name: 'news' });
    for (const invalid of ['dblive:ns:posts:id', 'dblive:posts:', 'dblive:_users', 'dblive:$unknown:name', 'dblive:$broadcast']) {
      expect(parseFlatLiveChannel(invalid)).toBeNull();
    }
  });

  it('publishes one batch envelope covering both table and document subscribers', async () => {
    const sent = vi.fn(async (_url: string, _init: { body: string }) => new Response(null, { status: 200 }));
    const binding = { idFromName: vi.fn(), get: vi.fn(() => ({ fetch: sent })) } as unknown as DurableObjectNamespace;
    const env = { DATABASE_LIVE: binding };
    const changes = [
      { docId: 'n1', type: 'added' as const, data: { id: 'n1' } },
      { docId: 'n2', type: 'removed' as const, data: { id: 'n2' } },
    ];
    await emitFlatLiveChanges(env, 'notes', changes, true);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toBe('http://internal/internal/primary-publish');
    expect(JSON.parse(sent.mock.calls[0][1].body)).toMatchObject({
      topic: 'dblive:notes', deliveryId: expect.any(String),
      message: { type: 'changes', batch: true, changes },
    });
    await expect(publishFlatLiveBroadcast(env, 'dblive:notes', 'notice', {})).rejects.toThrow(/custom Live channel/);
    expect(sent).toHaveBeenCalledTimes(1);
  });
});
