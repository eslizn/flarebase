export interface AdminSessionRotation {
  sessionId: string;
  currentRefreshTokens: string[];
  nextRefreshToken: string;
  expiresAt: string;
}

export interface UserSessionRotation {
  sessionId: string;
  currentRefreshToken: string;
  nextRefreshToken: string;
  expiresAt: string;
  rotatedAt: string;
}

export interface AtomicSessionInsert {
  id: string;
  userId: string;
  refreshToken: string;
  previousRefreshToken: string | null;
  rotatedAt: string | null;
  expiresAt: string;
  createdAt: string;
  metadata: string | null;
}

/**
 * Privileged persistence used by the internal auth services, not the
 * application BusinessTableStorage or a public SQL entry point.
 */
export interface D1AuthPersistence {
  /** Stable backend identity shared by wrappers around the same binding. */
  readonly storageIdentity?: object;

  /**
   * Execute a query and return all matching rows.
   * SQL uses SQLite `?` placeholders.
   */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;

  /**
   * Execute a query and return the first row, or null.
   */
  first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;

  /**
   * Execute a statement that doesn't return rows (INSERT, UPDATE, DELETE).
   */
  run(sql: string, params?: unknown[]): Promise<void>;

  /**
   * Execute multiple statements atomically.
   */
  batch(statements: { sql: string; params?: unknown[] }[]): Promise<void>;

  /** Execute a transaction serialized by a logical lock key. */
  batchWithLock(lockKey: string | string[], statements: { sql: string; params?: unknown[] }[]): Promise<void>;

  /** Atomically replace one admin session credential if it is still current. */
  compareAndSwapAdminSession(rotation: AdminSessionRotation): Promise<boolean>;

  /** Atomically rotate one user session credential if it is still current. */
  compareAndSwapUserSession(rotation: UserSessionRotation): Promise<boolean>;

  /** Insert a session and enforce the per-user cap in the same transaction. */
  createSessionWithLimit(session: AtomicSessionInsert, maxSessions: number): Promise<void>;
}
