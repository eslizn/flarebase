import { describe, expect, it, vi } from 'vitest';
import { DatabaseWriteConflict, type BusinessTableStorage } from '../lib/cloudflare/database/table-operations.js';
import type { Env } from '../types.js';
import { resolveBusinessTableStorage } from '../lib/business-table-storage.js';
import { createTableStorageStub, executeTableObjectCommand, tableObjectName } from '../lib/table-do-transport.js';

function fixture() {
  const fetch = vi.fn().mockResolvedValue(Response.json({ value: { id: 'one' } }));
  const idFromName = vi.fn((name: string) => name);
  const binding = { idFromName, get: vi.fn(() => ({ fetch })) } as unknown as DurableObjectNamespace;
  return { binding, fetch, idFromName };
}

describe('private table object protocol', () => {
  it('routes a DO table to its canonical name without consulting D1', async () => {
    const { binding, fetch, idFromName } = fixture();
    const database = resolveBusinessTableStorage({ TABLE_STORAGE: binding } as Env,
      { Jobs: { storage: 'do' }, posts: {} }, 'Jobs');
    expect(idFromName).toHaveBeenCalledWith(tableObjectName('jobs'));
    await expect(database.readRecord('Jobs', 'one')).resolves.toEqual({ id: 'one' });
    expect(fetch).toHaveBeenCalledWith('https://table-storage.internal/operation', {
      method: 'POST',
      body: JSON.stringify({ table: 'Jobs', method: 'readRecord', args: ['one'] }),
    });
    expect(() => database.readRecord('posts', 'one')).toThrow(/Unknown business table/);
    expect(() => resolveBusinessTableStorage({ DB: {} } as Env, { Jobs: { storage: 'do' } }, 'Jobs'))
      .toThrow(/DO table storage binding is unavailable/);
  });

  it('preserves the distinction between a stale-snapshot conflict and an ordinary error', async () => {
    const { binding, fetch } = fixture();
    const database = createTableStorageStub(binding, 'jobs');
    fetch.mockResolvedValueOnce(Response.json({ conflict: true }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ message: 'Record already exists.' }, { status: 409 }));
    await expect(database.commitBatch('jobs', [])).rejects.toBeInstanceOf(DatabaseWriteConflict);
    await expect(database.commitBatch('jobs', [])).rejects.toMatchObject({ status: 409, message: 'Record already exists.' });
  });

  it('binds private cursor requests to the same table as the storage object', async () => {
    const findByRecord = vi.fn().mockResolvedValue(null);
    const port = { responseCursors: { findByRecord } } as unknown as BusinessTableStorage;
    await expect(executeTableObjectCommand(port, { table: 'jobs', method: 'cursor:findByRecord', args: ['posts', 'one'] }))
      .rejects.toMatchObject({ status: 400 });
    expect(findByRecord).not.toHaveBeenCalled();
    await expect(executeTableObjectCommand(port, { table: 'jobs', method: 'cursor:findByRecord', args: ['jobs', 'one'] }))
      .resolves.toBeNull();
    expect(findByRecord).toHaveBeenCalledWith('jobs', 'one');
  });
});
