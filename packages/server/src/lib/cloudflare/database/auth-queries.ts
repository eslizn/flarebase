import type { D1AuthPersistence as AuthDb } from './auth-persistence.js';

export function listCanonicalUserIdsByPhone(db: AuthDb, phone: string): Promise<{ id: string }[]> {
  return db.query<{ id: string }>(
    'SELECT id FROM _users WHERE phone = ? ORDER BY createdAt ASC LIMIT 2',
    [phone],
  );
}

export function getCanonicalUserIdByEmail(db: AuthDb, email: string): Promise<{ id: string } | null> {
  return db.first<{ id: string }>('SELECT id FROM _users WHERE lower(email) = lower(?)', [email]);
}

export function getActiveReplacementSession(
  db: AuthDb, sessionId: string, userId: string, now: string,
): Promise<Record<string, unknown> | null> {
  return db.first(
    `SELECT id, userId, refreshToken, expiresAt FROM _sessions
     WHERE id = ? AND userId = ? AND expiresAt > ?`,
    [sessionId, userId, now],
  );
}

export function findSessionRecord(db: AuthDb, sessionId: string): Promise<Record<string, unknown> | null> {
  return db.first('SELECT * FROM _sessions WHERE id = ?', [sessionId]);
}

export function getSessionOwner(db: AuthDb, sessionId: string): Promise<Record<string, unknown> | null> {
  return db.first('SELECT userId, expiresAt FROM _sessions WHERE id = ?', [sessionId]);
}

export function findActiveSessionId(
  db: AuthDb, sessionId: string, userId: string, now: string,
): Promise<{ id: string } | null> {
  return db.first<{ id: string }>(
    `SELECT id FROM _sessions
         WHERE id = ? AND userId = ? AND expiresAt > ?`,
    [sessionId, userId, now],
  );
}

export function recordLastSignedIn(db: AuthDb, userId: string, now: string): Promise<void> {
  return db.run('UPDATE _users SET lastSignedInAt = ? WHERE id = ?', [now, userId]);
}

export function getPublicProfile(db: AuthDb, userId: string): Promise<Record<string, unknown> | null> {
  return db.first(
    'SELECT id, email, displayName, avatarUrl, role, isAnonymous, createdAt, updatedAt FROM _users_public WHERE id = ?',
    [userId],
  );
}

export async function deleteManagedUserRecords(db: AuthDb, userId: string): Promise<void> {
  await db.batch([
    { sql: `DELETE FROM _email_tokens WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _sessions WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _oauth_accounts WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _mfa_recovery_codes WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _mfa_factors WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _webauthn_credentials WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _passkey_index WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _email_index WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _phone_index WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _oauth_index WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _anon_index WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _push_devices WHERE userId = ?`, params: [userId] },
    { sql: `DELETE FROM _users_public WHERE id = ?`, params: [userId] },
    { sql: `DELETE FROM _users WHERE id = ?`, params: [userId] },
  ]);
}
