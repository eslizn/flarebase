import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

const { handlePrimaryD1Table } = vi.hoisted(() => ({
  handlePrimaryD1Table: vi.fn(),
}));
vi.mock('../lib/d1-handler.js', () => ({ handlePrimaryD1Table }));

describe('RoomsDO handler context', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('dispatches room table operations to the shared primary handler, with no DO or Worker HTTP fallback', async () => {
    const { RoomRuntime } = await import('../durable-objects/rooms-do.js');
    const fetch = vi.fn().mockRejectedValue(new Error('worker fetch should not be used'));
    vi.stubGlobal('fetch', fetch);
    const legacyDatabase = { idFromName: vi.fn() };
    const env = { DB: {}, DATABASE: legacyDatabase };
    const waitUntil = vi.fn();
    const room = Object.assign(Object.create(RoomRuntime.prototype), { env, config: {}, actor: { waitUntil } });
    const ctx = await room.buildHandlerContext();
    const row = { id: 'room-row', title: 'Room inserted' };
    handlePrimaryD1Table.mockResolvedValueOnce(Response.json(row, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ items: [row] }));

    expect(Object.keys(ctx.admin).sort()).toEqual(['actor', 'auth', 'broadcast', 'd1', 'kv', 'push', 'sql', 'table']);
    await expect(ctx.admin.table('signals').insert(row)).resolves.toEqual(row);
    await expect(ctx.admin.table('signals').where('title', '==', row.title).getList())
      .resolves.toMatchObject({ items: [row] });

    expect(handlePrimaryD1Table).toHaveBeenCalledTimes(2);
    const [internal, table, operation] = handlePrimaryD1Table.mock.calls[0];
    expect(internal.env).toBe(env);
    expect(internal.executionCtx.waitUntil).toBe(waitUntil);
    expect(internal.get('isInternalRequest')).toBe(true);
    expect(internal.get('auth')).toBeNull();
    expect(await internal.req.json()).toEqual(row);
    expect(table).toBe('signals');
    expect(operation).toEqual({ kind: 'insert' });
    expect(legacyDatabase.idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  }, 15_000);

  it('does not fall back when the primary binding or table is unavailable', async () => {
    const { buildRoomHandlerContext } = await import('../lib/functions.js');
    const legacyDatabase = { idFromName: vi.fn() };
    const env = { DATABASE: legacyDatabase };
    const { admin } = buildRoomHandlerContext({ env: env as never });
    await expect(admin.table('signals').count()).rejects.toMatchObject({ status: 500 });
    expect(handlePrimaryD1Table).not.toHaveBeenCalled();

    const primary = buildRoomHandlerContext({ env: { ...env, DB: {} } as never }).admin;
    handlePrimaryD1Table.mockResolvedValueOnce(Response.json({ code: 404, message: 'Table not found.' }, { status: 404 }));
    await expect(primary.table('missing').getOne('record')).rejects.toMatchObject({ status: 404 });
    expect(legacyDatabase.idFromName).not.toHaveBeenCalled();
  });
});
