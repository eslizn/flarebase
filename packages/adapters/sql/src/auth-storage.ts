import type {
  AdminSessionRotation, AtomicSessionInsert, AuthPersistencePort, UserSessionRotation,
} from '@flarebase/ports';

interface AuthD1Statement {
  bind(...params: unknown[]): AuthD1Statement;
  all(): Promise<{ results?: unknown[] }>;
  first(): Promise<unknown>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

interface AuthD1Binding {
  prepare(sql: string): AuthD1Statement;
  batch(statements: AuthD1Statement[]): Promise<unknown>;
}

class D1AuthDb implements AuthPersistencePort {
  constructor(private readonly db: AuthD1Binding) {}

  get storageIdentity(): object {
    return this.db;
  }

  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const stmt = params && params.length > 0
      ? this.db.prepare(sql).bind(...params)
      : this.db.prepare(sql);
    const result = await stmt.all();
    return (result.results ?? []) as T[];
  }

  async first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const stmt = params && params.length > 0
      ? this.db.prepare(sql).bind(...params)
      : this.db.prepare(sql);
    const row = await stmt.first();
    return (row ?? null) as T | null;
  }

  async run(sql: string, params?: unknown[]): Promise<void> {
    const stmt = params && params.length > 0
      ? this.db.prepare(sql).bind(...params)
      : this.db.prepare(sql);
    await stmt.run();
  }

  async batch(statements: { sql: string; params?: unknown[] }[]): Promise<void> {
    if (statements.length === 0) return;
    await this.db.batch(
      statements.map((s) =>
        s.params && s.params.length > 0
          ? this.db.prepare(s.sql).bind(...s.params)
          : this.db.prepare(s.sql),
      ),
    );
  }

  async batchWithLock(
    _lockKey: string | string[],
    statements: { sql: string; params?: unknown[] }[],
  ): Promise<void> {
    await this.batch(statements);
  }

  async compareAndSwapAdminSession(rotation: AdminSessionRotation): Promise<boolean> {
    if (rotation.currentRefreshTokens.length === 0) return false;
    const placeholders = rotation.currentRefreshTokens.map(() => '?').join(', ');
    const result = await this.db.prepare(
      `UPDATE _admin_sessions
       SET refreshToken = ?, expiresAt = ?
       WHERE id = ? AND refreshToken IN (${placeholders}) AND expiresAt > ?`,
    ).bind(
      rotation.nextRefreshToken,
      rotation.expiresAt,
      rotation.sessionId,
      ...rotation.currentRefreshTokens,
      new Date().toISOString(),
    ).run();
    return (result.meta?.changes ?? 0) === 1;
  }

  async compareAndSwapUserSession(rotation: UserSessionRotation): Promise<boolean> {
    const result = await this.db.prepare(
      `UPDATE _sessions
       SET refreshToken = ?, previousRefreshToken = ?, rotatedAt = ?, expiresAt = ?,
           metadata = json_set(COALESCE(metadata, '{}'), '$.lastActiveAt', ?)
       WHERE id = ? AND refreshToken = ? AND expiresAt > ?`,
    ).bind(
      rotation.nextRefreshToken,
      rotation.currentRefreshToken,
      rotation.rotatedAt,
      rotation.expiresAt,
      rotation.rotatedAt,
      rotation.sessionId,
      rotation.currentRefreshToken,
      new Date().toISOString(),
    ).run();
    return (result.meta?.changes ?? 0) === 1;
  }

  async createSessionWithLimit(session: AtomicSessionInsert, maxSessions: number): Promise<void> {
    const insert = this.db.prepare(
      `INSERT INTO _sessions
       (id, userId, refreshToken, previousRefreshToken, rotatedAt, expiresAt, createdAt, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      session.id,
      session.userId,
      session.refreshToken,
      session.previousRefreshToken,
      session.rotatedAt,
      session.expiresAt,
      session.createdAt,
      session.metadata,
    );

    if (maxSessions <= 0) {
      await insert.run();
      return;
    }

    // D1 batch statements execute atomically and serially. Remove expired
    // rows, insert, then retain the authoritative new session plus the newest
    // remaining rows.
    const cleanExpired = this.db.prepare(
      `DELETE FROM _sessions WHERE userId = ? AND expiresAt <= ?`,
    ).bind(session.userId, session.createdAt);
    const prune = this.db.prepare(
      `DELETE FROM _sessions
       WHERE id IN (
         SELECT id FROM _sessions
         WHERE userId = ?
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC, createdAt DESC, id DESC
         LIMIT -1 OFFSET ?
       )`,
    ).bind(session.userId, session.id, maxSessions);
    await this.db.batch([cleanExpired, insert, prune]);
  }
}

export function createD1AuthPersistence(binding: unknown): AuthPersistencePort {
  if (!binding || typeof (binding as { prepare?: unknown }).prepare !== 'function') {
    throw new Error('DB D1 binding is not available in the environment.');
  }
  return new D1AuthDb(binding as AuthD1Binding);
}
