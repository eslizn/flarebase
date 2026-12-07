import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import {
  createSessionAndTokens,
  generateAccessToken,
  getAccessTokenTTL,
  getMaxActiveSessions,
  getRefreshTokenTTL,
  getUserSecret,
} from '../lib/auth-session-issuer.js';
import { buildFunctionContext, buildRoomHandlerContext } from '../lib/functions.js';
import { verifyAccessToken } from '../lib/jwt.js';
import { authMiddleware } from '../middleware/auth.js';
import type { Env } from '../types.js';

interface SqliteStatementDescriptor {
  sql: string;
  params: unknown[];
}

function toSqlValue(value: unknown): string | number | bigint | Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) {
    return value;
  }
  return JSON.stringify(value);
}

/**
 * In-memory D1 mock backed by real SQLite (`node:sqlite`), preserving D1's
 * atomic batch semantics, UNIQUE constraints, and RETURNING clauses.
 */
function createSqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF;');

  const executeStatement = <T = Record<string, unknown>>(
    desc: SqliteStatementDescriptor,
  ): { results: T[]; success: true; meta: { changes: number; last_row_id?: number } } => {
    const stmt = raw.prepare(desc.sql);
    const params = desc.params.map(toSqlValue);
    const trimmed = desc.sql.trim().toUpperCase();
    const returnsRows = trimmed.startsWith('SELECT')
      || trimmed.startsWith('PRAGMA')
      || trimmed.startsWith('WITH')
      || /\bRETURNING\b/i.test(desc.sql);
    if (returnsRows) {
      const rows = stmt.all(...params) as T[];
      return {
        results: rows.map((row) => ({ ...row })),
        success: true,
        meta: { changes: 0 },
      };
    }
    const info = stmt.run(...params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes ?? 0),
        ...(info.lastInsertRowid !== undefined ? { last_row_id: Number(info.lastInsertRowid) } : {}),
      },
    };
  };

  const makeStatement = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    const desc: SqliteStatementDescriptor = { sql, params };
    const statement = {
      __desc: desc,
      bind(...values: unknown[]) {
        return makeStatement(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const { results } = executeStatement<Record<string, unknown>>(desc);
        const row = results[0];
        if (!row) return null;
        if (colName !== undefined) return (row[colName] ?? null) as T | null;
        return row as T;
      },
      async run() {
        return executeStatement(desc);
      },
      async all<T = Record<string, unknown>>() {
        return executeStatement<T>(desc);
      },
      async raw<T = unknown[]>() {
        const { results } = executeStatement<Record<string, unknown>>(desc);
        return results.map((row) => Object.values(row)) as T[];
      },
    };
    return statement as unknown as D1PreparedStatement;
  };

  const db = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => {
          const desc = (statement as unknown as { __desc: SqliteStatementDescriptor }).__desc;
          return executeStatement<T>(desc);
        });
        raw.exec('COMMIT');
        return results;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(query: string) {
      raw.exec(query);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database;

  return { db, raw };
}

function createTestEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    JWT_USER_SECRET: 'test-user-secret-0123456789abcdef',
    ...overrides,
  } as Env;
}

describe('admin.d1 & admin.sql direct primary D1 access', () => {
  it('supports raw admin.d1 and parameterized admin.sql query/first/run/batch', async () => {
    const { db } = createSqliteD1();
    const env = createTestEnv(db);
    const ctx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/sql-test'),
      auth: null,
      config: {},
      env,
    });

    const admin = ctx.admin as NonNullable<typeof ctx.admin> & {
      d1: D1Database;
      sql: {
        query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
        first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
        run(sql: string, params?: unknown[]): Promise<{ changes: number; lastRowId?: number }>;
        batch<T = Record<string, unknown>>(
          statements: Array<{ sql: string; params?: unknown[] }>,
        ): Promise<Array<{ results: T[] }>>;
      };
    };

    expect(admin.d1).toBe(db);
    await admin.d1.exec(
      'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, qty INTEGER NOT NULL)',
    );

    const insertRes = await admin.sql.run('INSERT INTO items (name, qty) VALUES (?, ?)', ['widget', 3]);
    expect(insertRes.changes).toBe(1);
    expect(insertRes.lastRowId).toBe(1);

    const firstRow = await admin.sql.first<{ id: number; name: string; qty: number }>(
      'SELECT id, name, qty FROM items WHERE name = ?',
      ['widget'],
    );
    expect(firstRow).toEqual({ id: 1, name: 'widget', qty: 3 });
    await expect(admin.sql.first('SELECT * FROM items WHERE name = ?', ['missing'])).resolves.toBeNull();

    const batchRes = await admin.sql.batch<{ id: number; name: string; qty: number }>([
      { sql: 'INSERT INTO items (name, qty) VALUES (?, ?)', params: ['gadget', 5] },
      { sql: 'UPDATE items SET qty = qty + ? WHERE name = ?', params: [2, 'widget'] },
      { sql: 'SELECT name, qty FROM items ORDER BY name ASC' },
    ]);
    expect(batchRes[2]?.results).toEqual([
      { name: 'gadget', qty: 5 },
      { name: 'widget', qty: 5 },
    ]);

    // Rollback atomicity when a later statement in batch violates UNIQUE
    await expect(
      admin.sql.batch([
        { sql: 'INSERT INTO items (name, qty) VALUES (?, ?)', params: ['rolled-back', 1] },
        { sql: 'INSERT INTO items (name, qty) VALUES (?, ?)', params: ['widget', 99] },
      ]),
    ).rejects.toThrow(/UNIQUE/i);

    const rows = await admin.sql.query<{ name: string }>('SELECT name FROM items ORDER BY name ASC');
    expect(rows.map((r) => r.name)).toEqual(['gadget', 'widget']);
  });

  it('exposes aligned d1, sql, auth, and kv on RoomHandlerContext.admin', async () => {
    const { db } = createSqliteD1();
    const env = createTestEnv(db);
    const roomCtx = buildRoomHandlerContext({ env, config: {} });

    expect(roomCtx.admin.d1).toBe(db);
    await roomCtx.admin.d1.exec('CREATE TABLE room_logs (id TEXT PRIMARY KEY, msg TEXT)');
    await roomCtx.admin.sql.run('INSERT INTO room_logs (id, msg) VALUES (?, ?)', ['r1', 'hello']);
    await expect(
      roomCtx.admin.sql.first<{ msg: string }>('SELECT msg FROM room_logs WHERE id = ?', ['r1']),
    ).resolves.toEqual({ msg: 'hello' });

    const { user, created } = await roomCtx.admin.auth.upsertExternalIdentity({
      provider: 'external-sso',
      providerUserId: 'room-sub-1',
      displayName: 'Room Player',
    });
    expect(created).toBe(true);
    expect(user.displayName).toBe('Room Player');
  });
});

describe('admin.auth external identity binding & session issuance', () => {
  it('creates, updates idempotently, resolves by external identity, and issues verifiable sessions', async () => {
    const { db } = createSqliteD1();
    const env = createTestEnv(db, {
      FLAREBASE_CONFIG: JSON.stringify({ auth: { session: { maxActiveSessions: 2 } } }),
    } as Partial<Env>);

    const ctx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/login'),
      auth: null,
      config: { auth: { session: { maxActiveSessions: 2 } } },
      env,
    });
    const adminAuth = ctx.admin.auth;

    await expect(adminAuth.getUserByExternalIdentity('custom-idp', 'ext-100')).resolves.toBeNull();

    // First login creates passwordless user with custom userId, role, claims, metadata
    const first = await adminAuth.upsertExternalIdentity({
      provider: 'custom-idp',
      providerUserId: 'ext-100',
      userId: 'usr-stable-100',
      displayName: 'Alice',
      avatarUrl: 'https://cdn.example.test/a.png',
      role: 'member',
      locale: 'zh-CN',
      customClaims: { plan: 'pro', tier: 2 },
      metadata: { source: 'mobile' },
      appMetadata: { internalTag: 'beta' },
    });
    expect(first.created).toBe(true);
    expect(first.user.id).toBe('usr-stable-100');
    expect(first.user.email).toBeNull();
    expect(first.user.role).toBe('member');
    expect(first.user.displayName).toBe('Alice');
    expect(first.user.customClaims).toEqual({ plan: 'pro', tier: 2 });
    expect(first.user.metadata).toEqual({ source: 'mobile' });
    expect(first.user.appMetadata).toEqual({ internalTag: 'beta' });
    expect(first.user).not.toHaveProperty('passwordHash');

    // Look up by external identity
    const lookedUp = await adminAuth.getUserByExternalIdentity('custom-idp', 'ext-100');
    expect(lookedUp?.id).toBe('usr-stable-100');
    expect(lookedUp?.displayName).toBe('Alice');

    // _users_public projection should be populated for /admin visibility
    const publicRow = await ctx.admin.sql.first<{ id: string; displayName: string; role: string }>(
      'SELECT id, displayName, role FROM _users_public WHERE id = ?',
      ['usr-stable-100'],
    );
    expect(publicRow).toEqual({ id: 'usr-stable-100', displayName: 'Alice', role: 'member' });

    // Second login is idempotent (created: false, preserves original userId, applies updates)
    const second = await adminAuth.upsertExternalIdentity({
      provider: 'custom-idp',
      providerUserId: 'ext-100',
      userId: 'usr-different-ignored',
      displayName: 'Alice Updated',
      customClaims: { plan: 'enterprise' },
    });
    expect(second.created).toBe(false);
    expect(second.user.id).toBe('usr-stable-100');
    expect(second.user.displayName).toBe('Alice Updated');
    expect(second.user.customClaims).toEqual({ plan: 'enterprise' });

    // Issue native FlareBase session with optional per-session customClaims override
    const session = await adminAuth.createSession('usr-stable-100', {
      ip: '203.0.113.7',
      userAgent: 'TestClient/1.0',
      customClaims: { device: 'ios', sub: 'spoofed-sub' },
    });
    expect(session.user.id).toBe('usr-stable-100');
    expect(session.accessToken).toBeTruthy();
    expect(session.refreshToken).toBeTruthy();
    expect(session.sessionId).toBeTruthy();

    // Access token verifies cleanly with JWT verifier and strips spoofed system claims
    const verified = await verifyAccessToken(session.accessToken, env.JWT_USER_SECRET!);
    expect(verified.sub).toBe('usr-stable-100');
    expect(verified.sid).toBe(session.sessionId);
    expect(verified.role).toBe('member');
    expect(verified.custom).toEqual({ plan: 'enterprise', device: 'ios' });

    // Access token authenticates cleanly through authMiddleware
    const app = new Hono<{ Bindings: Env }>();
    app.use('/api/*', authMiddleware);
    app.get('/api/whoami', (c) => c.json({ auth: c.get('auth' as never) }));
    const whoami = await app.fetch(
      new Request('https://example.test/api/whoami', {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }),
      env,
    );
    expect(whoami.status).toBe(200);
    const whoamiBody = (await whoami.json()) as { auth: { id: string; role: string; custom: Record<string, unknown> } };
    expect(whoamiBody.auth.id).toBe('usr-stable-100');
    expect(whoamiBody.auth.role).toBe('member');
    expect(whoamiBody.auth.custom).toEqual({ plan: 'enterprise', device: 'ios' });

    // maxActiveSessions: 2 evicts oldest when issuing 3rd session
    await adminAuth.createSession('usr-stable-100');
    await adminAuth.createSession('usr-stable-100');
    const sessionsBeforeRevoke = await ctx.admin.sql.query<{ id: string }>(
      'SELECT id FROM _sessions WHERE userId = ?',
      ['usr-stable-100'],
    );
    expect(sessionsBeforeRevoke).toHaveLength(2);

    // revokeAllSessions clears all sessions
    await adminAuth.revokeAllSessions('usr-stable-100');
    const sessionsAfterRevoke = await ctx.admin.sql.query<{ id: string }>(
      'SELECT id FROM _sessions WHERE userId = ?',
      ['usr-stable-100'],
    );
    expect(sessionsAfterRevoke).toHaveLength(0);
  });

  it('handles concurrent first-login races idempotently with a single user created', async () => {
    const { db } = createSqliteD1();
    const env = createTestEnv(db);
    const ctx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/login'),
      auth: null,
      config: {},
      env,
    });

    const results = await Promise.all([
      ctx.admin.auth.upsertExternalIdentity({
        provider: 'partner-oidc',
        providerUserId: 'race-sub-1',
        displayName: 'Racer',
      }),
      ctx.admin.auth.upsertExternalIdentity({
        provider: 'partner-oidc',
        providerUserId: 'race-sub-1',
        displayName: 'Racer',
      }),
      ctx.admin.auth.upsertExternalIdentity({
        provider: 'partner-oidc',
        providerUserId: 'race-sub-1',
        displayName: 'Racer',
      }),
    ]);

    const uniqueUserIds = new Set(results.map((r) => r.user.id));
    expect(uniqueUserIds.size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.filter((r) => !r.created)).toHaveLength(2);

    const userRows = await ctx.admin.sql.query('SELECT id FROM _users');
    const oauthRows = await ctx.admin.sql.query('SELECT id FROM _oauth_accounts');
    expect(userRows).toHaveLength(1);
    expect(oauthRows).toHaveLength(1);
  });

  it('rejects conflicting custom userId with 409 and disabled or missing users on createSession', async () => {
    const { db } = createSqliteD1();
    const env = createTestEnv(db);
    const ctx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/login'),
      auth: null,
      config: {},
      env,
    });

    await ctx.admin.auth.upsertExternalIdentity({
      provider: 'idp-a',
      providerUserId: 'sub-1',
      userId: 'shared-id-1',
    });

    // Different external identity requesting the same custom userId must fail with 409
    await expect(
      ctx.admin.auth.upsertExternalIdentity({
        provider: 'idp-a',
        providerUserId: 'sub-2',
        userId: 'shared-id-1',
      }),
    ).rejects.toMatchObject({ code: 409, slug: 'user-id-conflict' });

    // Unknown userId on createSession must fail with 404
    await expect(ctx.admin.auth.createSession('nonexistent-user')).rejects.toMatchObject({
      code: 404,
      slug: 'user-not-found',
    });

    // Disabled user must be rejected with 403 on createSession
    await ctx.admin.auth.updateUser('shared-id-1', { disabled: true });
    await expect(ctx.admin.auth.createSession('shared-id-1')).rejects.toMatchObject({
      code: 403,
      slug: 'account-disabled',
    });
  });

  it('resolves session configuration defaults/overrides and issues access tokens directly via auth-session-issuer', async () => {
    const { db } = createSqliteD1();
    const defaultEnv = createTestEnv(db);
    expect(getUserSecret(defaultEnv)).toBe('test-user-secret-0123456789abcdef');
    expect(() => getUserSecret({ DB: db } as Env)).toThrow(/JWT_USER_SECRET/);
    expect(getAccessTokenTTL(defaultEnv)).toBe('15m');
    expect(getRefreshTokenTTL(defaultEnv)).toBe('28d');
    expect(getMaxActiveSessions(defaultEnv)).toBe(0);

    const customEnv = createTestEnv(db, {
      FLAREBASE_CONFIG: JSON.stringify({
        auth: {
          session: {
            accessTokenTTL: '30m',
            refreshTokenTTL: '14d',
            maxActiveSessions: 5,
          },
        },
      }),
    } as Partial<Env>);
    expect(getAccessTokenTTL(customEnv)).toBe('30m');
    expect(getRefreshTokenTTL(customEnv)).toBe('14d');
    expect(getMaxActiveSessions(customEnv)).toBe(5);

    const token = await generateAccessToken(
      customEnv,
      { id: 'u-1', email: null, role: 'user', isAnonymous: 0, customClaims: JSON.stringify({ team: 'core' }) },
      { scope: 'extra', sub: 'ignored' },
      'sid-1',
    );
    const decoded = await verifyAccessToken(token, customEnv.JWT_USER_SECRET!);
    expect(decoded.sub).toBe('u-1');
    expect(decoded.sid).toBe('sid-1');
    expect(decoded.custom).toEqual({ team: 'core', scope: 'extra' });

    const ctx = buildFunctionContext({
      request: new Request('https://example.test/api/functions/login'),
      auth: null,
      config: {},
      env: customEnv,
    });
    const { user } = await ctx.admin.auth.upsertExternalIdentity({
      provider: 'direct-test',
      providerUserId: 'direct-1',
    });
    const issued = await createSessionAndTokens(customEnv, String(user.id), '127.0.0.1', 'unit');
    expect(issued.accessToken).toBeTruthy();
    expect(issued.refreshToken).toBeTruthy();
    expect(issued.sessionId).toBeTruthy();
  });
});
