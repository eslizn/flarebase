import { describe, expect, it, vi } from 'vitest';
import { createD1TableStorage, type D1RecordStatement } from '../../lib/cloudflare/database/d1-database.js';
import { createD1TableSchema } from '../../lib/cloudflare/database/d1-schema-init.js';
import { DatabaseWriteConflict } from '../../lib/cloudflare/database/table-operations.js';

function statement(bind: (...values: unknown[]) => Pick<D1RecordStatement, 'first' | 'all'>): D1RecordStatement {
  const unexpected = async () => { throw new Error('Unexpected unbound D1 operation'); };
  return { first: unexpected, all: unexpected, run: unexpected, bind: (...values) => ({
    run: unexpected, bind: () => { throw new Error('Unexpected second bind'); }, ...bind(...values),
  }) };
}

describe('D1 database port', () => {
  it('binds record values and returns the database row instead of the input', async () => {
    const row = { id: 'n1', title: 'stored', stamp: 'default' };
    const first = vi.fn().mockResolvedValue(row);
    const bind = vi.fn(() => ({ first, all: vi.fn() }));
    const prepare = vi.fn((_sql: string) => statement(bind));
    const store = createD1TableStorage({ prepare, batch: vi.fn() }, { notes: {} });

    await expect(store.insertRecord('notes', { id: 'n1', title: 'stored' })).resolves.toEqual(row);
    expect(prepare).toHaveBeenCalledWith('INSERT INTO "notes" ("id", "title") VALUES (?, ?) RETURNING *');
    expect(bind).toHaveBeenCalledWith('n1', 'stored');
    await expect(store.readRecord('notes', 'n1')).resolves.toEqual(row);
    expect(prepare).toHaveBeenLastCalledWith('SELECT * FROM "notes" WHERE "id" = ?');
    expect(bind).toHaveBeenLastCalledWith('n1');
  });

  it('returns null for absent rows and does not prepare queries for internal tables', async () => {
    const first = vi.fn().mockResolvedValue(null);
    const prepare = vi.fn(() => statement(vi.fn(() => ({ first, all: vi.fn() }))));
    const store = createD1TableStorage({ prepare, batch: vi.fn() }, { notes: {} });

    await expect(store.readRecord('notes', 'absent')).resolves.toBeNull();
    prepare.mockClear();
    await expect(store.readRecord('_users', 'u1')).rejects.toThrow(/Unknown business table/);
    await expect(store.insertRecord('_auth_meta', { key: 'k' })).rejects.toThrow(/Unknown business table/);
    await expect(store.updateRecord('_users', 'u1', { id: 'u1' }, {})).rejects.toThrow(/Unknown business table/);
    await expect(store.deleteRecord('_users', 'u1', { id: 'u1' })).rejects.toThrow(/Unknown business table/);
    await expect(store.readRecords('_users', ['u1'])).rejects.toThrow(/Unknown business table/);
    await expect(store.commitBatch('_users', [])).rejects.toThrow(/Unknown business table/);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('binds the immutable ID and reuses one full snapshot for every guarded column', async () => {
    const snapshot = { id: 'n1', title: 'original', count: 1, nullable: null };
    const committed = { ...snapshot, title: 'changed', count: 3 };
    const first = vi.fn().mockResolvedValueOnce(committed).mockResolvedValueOnce(null);
    const bind = vi.fn(() => ({ first, all: vi.fn() }));
    const prepare = vi.fn((_sql: string) => statement(bind));
    const store = createD1TableStorage({ prepare, batch: vi.fn() }, { notes: {} });

    await expect(store.updateRecord('notes', 'n1', snapshot, {
      id: { kind: 'set', value: 'ignored' },
      title: { kind: 'set', value: 'changed' },
      count: { kind: 'increment', value: 2 },
      nullable: { kind: 'unset' },
    })).resolves.toEqual(committed);
    expect(prepare).toHaveBeenLastCalledWith(
      'UPDATE "notes" SET "title" = ?1, "count" = COALESCE("count", 0) + ?2, "nullable" = NULL'
      + ' WHERE "id" = ?3 AND "title" COLLATE BINARY IS json_extract(?4, \'$[0]\')'
      + ' AND "count" COLLATE BINARY IS json_extract(?4, \'$[1]\')'
      + ' AND "nullable" COLLATE BINARY IS json_extract(?4, \'$[2]\') RETURNING *',
    );
    expect(bind).toHaveBeenLastCalledWith('changed', 2, 'n1', '["original",1,null]');
    await expect(store.deleteRecord('notes', 'n1', snapshot)).resolves.toBeNull();
    expect(bind).toHaveBeenLastCalledWith('n1', '["original",1,null]');
    expect(prepare).toHaveBeenCalledTimes(2);
    await expect(store.deleteRecord('notes', 'wrong-id', snapshot)).resolves.toBeNull();
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('translates only the private guard failure to an atomic write conflict', async () => {
    const specific = new Error('D1_ERROR', {
      cause: new Error('NOT NULL constraint failed: _flarebase_batch_guard.assertion'),
    });
    const businessConstraint = new Error('NOT NULL constraint failed: notes.title');
    const batch = vi.fn().mockRejectedValueOnce(specific).mockRejectedValueOnce(businessConstraint);
    const prepare = vi.fn(() => statement(vi.fn(() => ({ first: vi.fn(), all: vi.fn() }))));
    const store = createD1TableStorage({ prepare, batch }, { notes: {} });
    const mutations = [{ kind: 'delete' as const, id: 'stale', expected: { id: 'stale', title: 'old' } }];

    await expect(store.commitBatch('notes', mutations)).rejects.toBeInstanceOf(DatabaseWriteConflict);
    await expect(store.commitBatch('notes', mutations)).rejects.toBe(businessConstraint);
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[0][0]).toHaveLength(3);
  });
});

describe('D1 database query conformance', () => {
  function fixture() {
    const all = vi.fn().mockResolvedValue({ results: [{ id: 'note', flag: 1 }] });
    const bind = vi.fn((..._params: unknown[]) => ({ all, first: vi.fn() }));
    const prepare = vi.fn((_sql: string) => statement(bind));
    const batch = vi.fn((_statements: unknown[]) => Promise.resolve([]));
    const store = createD1TableStorage({ prepare, batch }, {
      notes: { schema: { flag: { type: 'boolean' }, title: { type: 'text' } }, fts: ['title'] },
      folders: {},
      grants: {},
    });
    return { all, bind, prepare, batch, store };
  }

  it('pushes candidate filters and paging to the provider, but counts the unpaged set', async () => {
    const { store, all, bind, prepare } = fixture();
    const query = await store.query('notes');
    const options = { filters: [['flag', '==', true]] as [['flag', '==', true]], pagination: { limit: 8, after: 'a' } };
    await expect(query.read(options)).resolves.toEqual([{ id: 'note', flag: 1 }]);
    expect(bind).toHaveBeenLastCalledWith(1, 'a', 8);
    expect(prepare.mock.lastCall?.[0]).toMatch(/SELECT "notes"\.\* FROM "notes"/);

    all.mockResolvedValueOnce({ results: [{ total: 17 }] });
    await expect(query.count(options)).resolves.toBe(17);
    expect(bind).toHaveBeenLastCalledWith(1);
    expect(prepare.mock.lastCall?.[0]).toMatch(/SELECT COUNT\(\*\)/);
  });

  it('only falls back to a substring query for terms too short for the index', async () => {
    const { store, all, bind, prepare } = fixture();
    expect(store.capabilities).toEqual({ search: true, relations: true });
    all.mockResolvedValueOnce({ results: [] });
    await expect(store.query('notes', 'long')).rejects.toMatchObject({ status: 503 });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.lastCall?.[0]).toContain('FROM "sqlite_master"');

    const short = await store.query('notes', 'ab');
    await expect(short.read({})).resolves.toHaveLength(1);
    expect(prepare.mock.lastCall?.[0]).not.toContain('MATCH');
    expect(prepare.mock.lastCall?.[0]).toContain('instr(lower(CAST');
    expect(bind.mock.lastCall?.[0]).toBe('ab');
  });

  it('checks the catalog for source and nested relation tables before preparing SQL', async () => {
    const { store, prepare } = fixture();
    await expect(store.query('_users')).rejects.toThrow(/Unknown business table/);
    await expect(store.readRecordsByField('_users', 'id', [])).rejects.toThrow(/Unknown business table/);
    await expect(store.readEqualRecords('_users', {}, 1)).rejects.toThrow(/Unknown business table/);
    await expect(store.importRecords('_users', [], false)).rejects.toThrow(/Unknown business table/);
    await expect(store.searchRelated('notes', {
      query: 'abc', order: [{ field: 'id', direction: 'asc' }], limit: 2, includeTotal: false,
      relation: {
        localField: 'folder', table: 'folders', whereAll: [],
        ancestry: {
          parentField: 'parent', parentTypeField: 'kind', stopParentType: 'root', maxDepth: 1, whereAll: [],
          grantSource: {
            table: 'grants', ancestorField: 'folder', whereAll: [],
            principalAny: [{ whereAll: [], groupMembership: {
              table: '_users', grantPrincipalField: 'grant', membershipGroupField: 'group', whereAll: [],
            } }],
          },
        },
      },
    })).rejects.toThrow(/Unknown business table/);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('commits imported rows once and never overwrites their original creation date in upsert mode', async () => {
    const { store, batch, prepare, bind } = fixture();
    await store.importRecords('notes', [{ id: 'one', createdAt: 'initial', title: 'new' }, { id: 'two' }], true);
    expect(prepare.mock.calls).toEqual([
      ['INSERT INTO "notes" ("id", "createdAt", "title") VALUES (?, ?, ?) ON CONFLICT("id") DO UPDATE SET "title" = excluded."title"'],
      ['INSERT INTO "notes" ("id") VALUES (?) ON CONFLICT("id") DO NOTHING'],
    ]);
    expect(bind.mock.calls).toEqual([['one', 'initial', 'new'], ['two']]);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.lastCall?.[0]).toHaveLength(2);
  });
});

describe('D1 database schema port', () => {
  it('uses the business catalog for rename preflight and rejects unconfigured tables without touching SQLite', async () => {
    const prepare = vi.fn();
    const schema = createD1TableSchema({ prepare, batch: vi.fn() }, {
      notes: { schema: { user: { type: 'string', references: '_users' } } },
      comments: { schema: { note: { type: 'string', references: 'notes' } } },
    });

    expect(schema.findReferencingTable('NOTES')).toBe('comments');
    expect(schema.findReferencingTable('_users')).toBeUndefined();
    await expect(schema.renameTable('_users', 'accounts')).rejects.toMatchObject({ status: 404 });
    expect(prepare).not.toHaveBeenCalled();
  });
});
