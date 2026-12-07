import { describe, expect, it, vi } from 'vitest';
import {
  SQLITE_RESPONSE_CURSOR_EXPIRY_INDEX_DDL,
  SQLITE_RESPONSE_CURSOR_TABLE_DDL,
  createD1ResponseCursorStore,
  createSqliteResponseCursorStore,
} from '../lib/cloudflare/database/response-cursor-store.js';

describe('response cursor provider stores', () => {
  it('initializes the SQLite schema once', async () => {
    const initialize = vi.fn(async () => undefined);
    const store = createSqliteResponseCursorStore(async () => [], initialize);
    await Promise.all([store.ensureReady(), store.ensureReady()]);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(SQLITE_RESPONSE_CURSOR_TABLE_DDL).toContain('UNIQUE ("table_name", "record_id")');
    expect(SQLITE_RESPONSE_CURSOR_EXPIRY_INDEX_DDL).toContain('"expires_at"');
  });

  it('initializes the table and expiry index through the D1 binding', async () => {
    const all = vi.fn(async () => ({ results: [] }));
    const statement = { all, bind: vi.fn(), first: vi.fn(), run: vi.fn() };
    statement.bind.mockReturnValue(statement);
    const prepare = vi.fn(() => statement);
    const store = createD1ResponseCursorStore({ prepare, batch: vi.fn() });

    await Promise.all([store.ensureReady(), store.ensureReady()]);
    expect(prepare.mock.calls).toEqual([[SQLITE_RESPONSE_CURSOR_TABLE_DDL], [SQLITE_RESPONSE_CURSOR_EXPIRY_INDEX_DDL]]);
    expect(statement.bind.mock.calls).toEqual([[], []]);
    expect(all).toHaveBeenCalledTimes(2);
  });
});
