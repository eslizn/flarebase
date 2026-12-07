import { describe, expect, it, vi } from 'vitest';

describe('auth D1 adapter', () => {
  it('uses only the primary DB binding for D1 authentication', async () => {
    const { getOptionalAuthRecords, resolveAuthDb } = await import('../lib/auth-db.js');
    const first = vi.fn().mockResolvedValue({ id: 'user-from-primary-db' });
    const legacyPrepare = vi.fn();
    const bind = vi.fn(() => ({ first }));
    const primary = { prepare: vi.fn(() => ({ bind })) };
    const legacy = { prepare: legacyPrepare };

    await expect(resolveAuthDb({ DB: primary, AUTH_DB: legacy }).getUserById('user-from-primary-db'))
      .resolves.toEqual({ id: 'user-from-primary-db' });
    expect(bind).toHaveBeenCalledExactlyOnceWith('user-from-primary-db');
    const records = resolveAuthDb({ DB: primary });
    expect(records).toBe(resolveAuthDb({ DB: primary }));
    expect(getOptionalAuthRecords({ DB: primary })).toBe(records);
    expect(getOptionalAuthRecords({ AUTH_DB: legacy })).toBeUndefined();
    expect(records).not.toHaveProperty('query');
    expect(records).not.toHaveProperty('batch');
    expect(legacyPrepare).not.toHaveBeenCalled();
    expect(() => resolveAuthDb({ AUTH_DB: legacy })).toThrow('DB D1 binding is not available');
    expect(() => resolveAuthDb({
      AUTH_POSTGRES: { connectionString: 'postgres://unused.example.test/auth' },
      AUTH_POSTGRES_URL: 'postgres://unused.example.test/auth',
    })).toThrow('DB D1 binding is not available');
  });

  it('rejects removed authentication storage selectors in object and JSON runtime config', async () => {
    const { parseConfig } = await import('../lib/runtime-config.js');
    const legacy = { auth: { provider: 'postgres' } };
    for (const value of [legacy, JSON.stringify(legacy)]) {
      expect(() => parseConfig({ FLAREBASE_CONFIG: value })).toThrow('Authentication uses the primary DB binding');
    }
  });

  it('uses one conditional D1 UPDATE as the admin-session rotation CAS', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ meta: { changes: 1 } })
      .mockResolvedValueOnce({ meta: { changes: 0 } });
    const bind = vi.fn((..._params: unknown[]) => ({ run }));
    const prepare = vi.fn((_sql: string) => ({ bind }));
    const { createD1AuthPersistence } = await import('../lib/cloudflare/database/auth-storage.js');
    const db = createD1AuthPersistence({ prepare });

    const rotation = {
      sessionId: 'session-1',
      currentRefreshTokens: ['sha256:current', 'legacy-current'],
      nextRefreshToken: 'sha256:next',
      expiresAt: '2099-01-01',
    };
    await expect(db.compareAndSwapAdminSession(rotation)).resolves.toBe(true);
    await expect(db.compareAndSwapAdminSession(rotation)).resolves.toBe(false);
    expect(prepare).toHaveBeenCalledTimes(2);
    const sql = String(prepare.mock.calls[0]?.[0]);
    expect(sql).toContain('UPDATE _admin_sessions');
    expect(sql).toContain('refreshToken IN (?, ?)');
    expect(bind.mock.calls[0]).toEqual([
      'sha256:next',
      '2099-01-01',
      'session-1',
      'sha256:current',
      'legacy-current',
      expect.any(String),
    ]);
    expect(bind.mock.calls[0]).toHaveLength(6);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('uses one exact-token D1 UPDATE as the user-session rotation CAS', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ meta: { changes: 1 } })
      .mockResolvedValueOnce({ meta: { changes: 0 } });
    const bind = vi.fn((..._params: unknown[]) => ({ run }));
    const prepare = vi.fn((_sql: string) => ({ bind }));
    const { createD1AuthPersistence } = await import('../lib/cloudflare/database/auth-storage.js');
    const db = createD1AuthPersistence({ prepare });
    const rotation = {
      sessionId: 'user-session-1',
      currentRefreshToken: 'refresh-current',
      nextRefreshToken: 'refresh-next',
      expiresAt: '2099-01-01',
      rotatedAt: '2026-07-10T00:00:00.000Z',
    };

    await expect(db.compareAndSwapUserSession(rotation)).resolves.toBe(true);
    await expect(db.compareAndSwapUserSession(rotation)).resolves.toBe(false);
    const sql = String(prepare.mock.calls[0]?.[0]);
    expect(sql).toContain('UPDATE _sessions');
    expect(sql).toContain('id = ? AND refreshToken = ? AND expiresAt > ?');
    expect(bind.mock.calls[0]).toEqual([
      'refresh-next',
      'refresh-current',
      '2026-07-10T00:00:00.000Z',
      '2099-01-01',
      '2026-07-10T00:00:00.000Z',
      'user-session-1',
      'refresh-current',
      expect.any(String),
    ]);
    expect(bind.mock.calls[0]).toHaveLength(8);
  });

  it('creates and prunes capped D1 sessions in one atomic batch', async () => {
    const statements: Array<{ sql: string; bindings: unknown[] }> = [];
    const prepare = vi.fn((sql: string) => ({
      bind: vi.fn((...bindings: unknown[]) => ({ sql, bindings, run: vi.fn() })),
    }));
    const batch = vi.fn(async (items: Array<{ sql: string; bindings: unknown[] }>) => {
      statements.push(...items);
      return [];
    });
    const { createD1AuthPersistence } = await import('../lib/cloudflare/database/auth-storage.js');
    const db = createD1AuthPersistence({ prepare, batch });

    await db.createSessionWithLimit({
      id: 'new-session',
      userId: 'user-1',
      refreshToken: 'refresh-new',
      previousRefreshToken: null,
      rotatedAt: null,
      expiresAt: '2099-01-01T00:00:00.000Z',
      createdAt: '2026-07-12T00:00:00.000Z',
      metadata: null,
    }, 1);

    expect(batch).toHaveBeenCalledOnce();
    expect(statements).toHaveLength(3);
    expect(statements[0].sql).toContain('expiresAt <= ?');
    expect(statements[1].sql).toContain('INSERT INTO _sessions');
    expect(statements[2].sql).toContain('LIMIT -1 OFFSET ?');
    expect(statements[2].bindings).toEqual(['user-1', 'new-session', 1]);
  });
});
