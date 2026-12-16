import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerKv } from '../lib/cloudflare/binding-types.js';
import type { AuthDb } from '../lib/auth-db.js';
import { bindAuthRecords } from '../lib/cloudflare/database/d1-auth-records.js';

const {
  confirmEmailMock,
  confirmPhoneMock,
  deleteEmailMock,
  deleteEmailForUserMock,
  deleteEmailPendingMock,
  deletePhoneMock,
  deletePhonePendingMock,
  registerEmailPendingMock,
  registerPhonePendingMock,
  createUserMock,
  finalizeManagedUserCreationMock,
  getUserByIdMock,
  updateUserMock,
  finalizeManagedUserUpdateMock,
  buildPublicUserDataMock,
  syncPublicUserProjectionMock,
  deletePublicUserProjectionMock,
  hashPasswordMock,
} = vi.hoisted(() => ({
  confirmEmailMock: vi.fn(),
  confirmPhoneMock: vi.fn(),
  deleteEmailMock: vi.fn(),
  deleteEmailForUserMock: vi.fn(),
  deleteEmailPendingMock: vi.fn(),
  deletePhoneMock: vi.fn(),
  deletePhonePendingMock: vi.fn(),
  registerEmailPendingMock: vi.fn(),
  registerPhonePendingMock: vi.fn(),
  createUserMock: vi.fn(),
  finalizeManagedUserCreationMock: vi.fn(),
  getUserByIdMock: vi.fn(),
  updateUserMock: vi.fn(),
  finalizeManagedUserUpdateMock: vi.fn(),
  buildPublicUserDataMock: vi.fn(),
  syncPublicUserProjectionMock: vi.fn(),
  deletePublicUserProjectionMock: vi.fn(),
  hashPasswordMock: vi.fn(),
}));

vi.mock('../lib/auth-view.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/auth-view.js')>(),
  buildPublicUserData: buildPublicUserDataMock,
}));

vi.mock('../lib/public-user-profile.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/public-user-profile.js')>('../lib/public-user-profile.js');
  return {
    ...actual,
    deletePublicUserProjection: deletePublicUserProjectionMock,
    syncPublicUserProjection: syncPublicUserProjectionMock,
  };
});

vi.mock('../lib/password.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/password.js')>('../lib/password.js');
  return {
    ...actual,
    hashPassword: hashPasswordMock,
  };
});

import {
  createManagedAdminUser,
  deleteManagedAdminUser,
  normalizeAdminUserUpdates,
  prepareImportedPasswordHash,
  updateManagedAdminUser,
} from '../lib/admin-user-management.js';

function createMockAuthDb(): AuthDb & {
  _batchStatements: Array<{ sql: string; params?: unknown[] }>;
} {
  const batchStatements: Array<{ sql: string; params?: unknown[] }> = [];
  const records = bindAuthRecords({
    async query<T = Record<string, unknown>>(): Promise<T[]> {
      return [];
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      return null;
    },
    async run(): Promise<void> {},
    async compareAndSwapAdminSession(): Promise<boolean> {
      return false;
    },
    async compareAndSwapUserSession(): Promise<boolean> {
      return false;
    },
    async createSessionWithLimit(): Promise<void> {},
    async batch(statements: { sql: string; params?: unknown[] }[]): Promise<void> {
      batchStatements.push(...statements);
    },
    async batchWithLock(_lockKey: string | string[], statements: { sql: string; params?: unknown[] }[]): Promise<void> {
      batchStatements.push(...statements);
    },
  });
  return Object.assign(records, {
    confirmEmail: confirmEmailMock,
    confirmPhone: confirmPhoneMock,
    deleteEmail: deleteEmailMock,
    deleteEmailForUser: deleteEmailForUserMock,
    deleteEmailPending: deleteEmailPendingMock,
    deletePhone: deletePhoneMock,
    deletePhonePending: deletePhonePendingMock,
    registerEmailPending: registerEmailPendingMock,
    registerPhonePending: registerPhonePendingMock,
    createUser: createUserMock,
    finalizeManagedUserCreation: finalizeManagedUserCreationMock,
    getUserById: getUserByIdMock,
    updateUser: updateUserMock,
    finalizeManagedUserUpdate: finalizeManagedUserUpdateMock,
    _batchStatements: batchStatements,
  });
}

function createMockKv(options: { deleteError?: Error } = {}): WorkerKv {
  return {
    get: async () => null,
    getJson: async () => null,
    put: async () => undefined,
    delete: async () => {
      if (options.deleteError) throw options.deleteError;
    },
    list: async () => ({ keys: [] }),
  };
}

beforeEach(() => {
  confirmEmailMock.mockReset().mockResolvedValue(undefined);
  confirmPhoneMock.mockReset().mockResolvedValue(undefined);
  deleteEmailMock.mockReset().mockResolvedValue(undefined);
  deleteEmailForUserMock.mockReset().mockResolvedValue(undefined);
  deleteEmailPendingMock.mockReset().mockResolvedValue(undefined);
  deletePhoneMock.mockReset().mockResolvedValue(undefined);
  deletePhonePendingMock.mockReset().mockResolvedValue(undefined);
  registerEmailPendingMock.mockReset().mockResolvedValue('email-reservation-test');
  registerPhonePendingMock.mockReset().mockResolvedValue('phone-reservation-test');
  createUserMock.mockReset();
  finalizeManagedUserCreationMock.mockReset().mockResolvedValue(undefined);
  getUserByIdMock.mockReset();
  updateUserMock.mockReset();
  finalizeManagedUserUpdateMock.mockReset().mockResolvedValue(undefined);
  buildPublicUserDataMock.mockReset().mockReturnValue({
    displayName: 'Public User',
    createdAt: '2026-03-10T00:00:00.000Z',
    updatedAt: '2026-03-10T00:00:00.000Z',
  });
  syncPublicUserProjectionMock.mockReset().mockResolvedValue(undefined);
  deletePublicUserProjectionMock.mockReset().mockResolvedValue(undefined);
  hashPasswordMock.mockReset().mockImplementation(async (value: string) => `hashed:${value}`);
});

describe('normalizeAdminUserUpdates', () => {
  it('normalizes email and hashes password updates', async () => {
    const result = await normalizeAdminUserUpdates({
      email: '  USER@Example.com ',
      password: 'secret123',
      displayName: 'Test User',
    });

    expect(hashPasswordMock).toHaveBeenCalledWith('secret123');
    expect(result).toMatchObject({
      email: 'user@example.com',
      passwordHash: 'hashed:secret123',
      displayName: 'Test User',
    });
    expect('password' in result).toBe(false);
  });
});

describe('createManagedAdminUser', () => {
  it('writes the public projection without blocking on KV cache mirroring', async () => {
    const db = createMockAuthDb();
    const createdUser = {
      id: 'user-1',
      email: 'user@example.com',
      createdAt: '2026-03-10T00:00:00.000Z',
      updatedAt: '2026-03-10T00:00:00.000Z',
    };
    getUserByIdMock.mockResolvedValue(createdUser);

    const user = await createManagedAdminUser(db, {
      userId: 'user-1',
      email: 'user@example.com',
      passwordHash: 'hashed:secret123',
    }, {
      kv: createMockKv(),
    });

    expect(user).toEqual(createdUser);
    expect(finalizeManagedUserCreationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ userId: 'user-1', email: 'user@example.com' }),
        emailReservationId: 'email-reservation-test',
      }),
    );
    expect(syncPublicUserProjectionMock).toHaveBeenCalledWith(
      db,
      'user-1',
      buildPublicUserDataMock.mock.results[0]?.value,
      expect.objectContaining({ awaitCacheWrites: false }),
    );
  });

  it('does not delete an existing user when caller-supplied id collides', async () => {
    const db = createMockAuthDb();
    finalizeManagedUserCreationMock.mockRejectedValue(new Error('UNIQUE constraint failed: _users.id'));

    await expect(createManagedAdminUser(db, {
      userId: 'existing-user-id',
      email: 'contended@example.com',
      passwordHash: 'hashed:secret123',
    })).rejects.toMatchObject({ code: 500 });

    expect(deleteEmailPendingMock).toHaveBeenCalledWith(
      'contended@example.com',
      'existing-user-id',
      'email-reservation-test',
    );
    expect(db._batchStatements.some((statement) => (
      statement.sql.includes('DELETE FROM _users WHERE id = ?')
    ))).toBe(false);
    expect(deleteEmailMock).not.toHaveBeenCalledWith('contended@example.com');
  });
});

describe('deleteManagedAdminUser', () => {
  it('deletes auth rows atomically and downgrades cache invalidation failures to background warnings', async () => {
    const db = createMockAuthDb();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    getUserByIdMock.mockResolvedValue({ id: 'user-1' });

    const cacheError = new Error('profile-cache-down');
    const tasks: Promise<unknown>[] = [];
    try {
      const deleted = await deleteManagedAdminUser(db, 'user-1', {
        kv: createMockKv({ deleteError: cacheError }),
        executionCtx: { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } } as ExecutionContext,
      });

      expect(deleted).toBe(true);
      expect(db._batchStatements.map((statement) => statement.sql)).toEqual(expect.arrayContaining([
        'DELETE FROM _email_index WHERE userId = ?',
        'DELETE FROM _phone_index WHERE userId = ?',
        'DELETE FROM _oauth_index WHERE userId = ?',
        'DELETE FROM _anon_index WHERE userId = ?',
        'DELETE FROM _push_devices WHERE userId = ?',
        'DELETE FROM _users_public WHERE id = ?',
        'DELETE FROM _users WHERE id = ?',
      ]));

      expect(tasks).toHaveLength(1);
      await expect(Promise.all(tasks)).resolves.toEqual([undefined]);
      expect(errorSpy).toHaveBeenCalledWith('[FlareBase] Failed to invalidate public profile cache for user-1:', cacheError);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('updateManagedAdminUser', () => {
  it('updates the public projection without awaiting KV cache writes', async () => {
    const db = createMockAuthDb();
    const existingUser = {
      id: 'user-1',
      email: 'user@example.com',
      displayName: 'Before',
      authRevision: 4,
      createdAt: '2026-03-10T00:00:00.000Z',
      updatedAt: '2026-03-10T00:00:00.000Z',
    };
    const updatedUser = {
      id: 'user-1',
      email: 'user@example.com',
      displayName: 'After',
      authRevision: 5,
      createdAt: '2026-03-10T00:00:00.000Z',
      updatedAt: '2026-03-10T00:01:00.000Z',
    };
    getUserByIdMock
      .mockResolvedValueOnce(existingUser)
      .mockResolvedValueOnce(updatedUser);

    const updated = await updateManagedAdminUser(db, 'user-1', {
      displayName: 'After',
    }, {
      kv: createMockKv(),
    });

    expect(updated).toMatchObject({ displayName: 'After' });
    expect(finalizeManagedUserUpdateMock).toHaveBeenCalledWith({
      userId: 'user-1',
      expectedAuthRevision: 4,
      updates: { displayName: 'After' },
      contacts: [],
    });
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(syncPublicUserProjectionMock).toHaveBeenCalledWith(
      db,
      'user-1',
      buildPublicUserDataMock.mock.results[0]?.value,
      expect.objectContaining({ awaitCacheWrites: false }),
    );
  });

  it('rejects a stale contact update without rolling back or deleting another winner', async () => {
    const db = createMockAuthDb();
    const existingUser = {
      id: 'user-1',
      email: 'old@example.com',
      displayName: 'Before',
      createdAt: '2026-03-10T00:00:00.000Z',
      updatedAt: '2026-03-10T00:00:00.000Z',
    };
    getUserByIdMock.mockResolvedValue(existingUser);
    finalizeManagedUserUpdateMock.mockRejectedValue(new Error('AUTH_STATE_CONFLICT'));

    await expect(updateManagedAdminUser(db, 'user-1', {
      email: 'new@example.com',
    })).rejects.toMatchObject({ code: 409 });

    expect(registerEmailPendingMock).toHaveBeenCalledWith('new@example.com', 'user-1');
    expect(finalizeManagedUserUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        expectedAuthRevision: 0,
        contacts: [expect.objectContaining({
          kind: 'email',
          previousValue: 'old@example.com',
          nextValue: 'new@example.com',
          reservationId: 'email-reservation-test',
        })],
      }),
    );
    expect(deleteEmailPendingMock).toHaveBeenCalledWith(
      'new@example.com',
      'user-1',
      'email-reservation-test',
    );
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(confirmEmailMock).not.toHaveBeenCalled();
    expect(deleteEmailForUserMock).not.toHaveBeenCalled();
    expect(syncPublicUserProjectionMock).not.toHaveBeenCalled();
  });
});

describe('prepareImportedPasswordHash', () => {
  it('reuses valid hashes and hashes plain passwords', async () => {
    const { hashPassword } = await vi.importActual<typeof import('../lib/password.js')>('../lib/password.js');
    const existingHash = await hashPassword('fixture-password');

    await expect(prepareImportedPasswordHash({ passwordHash: existingHash })).resolves.toBe(existingHash);
    await expect(prepareImportedPasswordHash({ password: 'secret123' })).resolves.toBe('hashed:secret123');
    expect(hashPasswordMock).toHaveBeenCalledWith('secret123');
  });

  it('distinguishes malformed imports from intentionally passwordless users', async () => {
    await expect(prepareImportedPasswordHash({ passwordHash: '$2b$12$incomplete' }))
      .rejects.toMatchObject({ code: 400, slug: 'validation-failed' });
    await expect(prepareImportedPasswordHash({})).resolves.toBe('');
  });
});

describe('admin user management security validations', () => {
  it('syncs status and disabled fields and rejects contradictions, invalid passwordHash, or oversized customClaims', async () => {
    await expect(normalizeAdminUserUpdates({ status: 'suspended' })).resolves.toMatchObject({
      status: 'suspended',
      disabled: true,
    });
    await expect(normalizeAdminUserUpdates({ disabled: true })).resolves.toMatchObject({
      disabled: true,
      status: 'disabled',
    });
    await expect(normalizeAdminUserUpdates({ disabled: false })).resolves.toMatchObject({
      disabled: false,
      status: 'active',
    });
    await expect(normalizeAdminUserUpdates({ status: 'active', disabled: true })).rejects.toMatchObject({ code: 400 });
    await expect(normalizeAdminUserUpdates({ status: 'banned', disabled: false })).rejects.toMatchObject({ code: 400 });
    await expect(normalizeAdminUserUpdates({ passwordHash: 'not-a-valid-hash' })).rejects.toMatchObject({ code: 400 });
    await expect(normalizeAdminUserUpdates({ customClaims: { big: 'x'.repeat(4100) } })).rejects.toMatchObject({ code: 400 });
  });

  it('revokes _sessions atomically in finalizeManagedUserUpdate when disabling or updating passwordHash', async () => {
    const batchStatements: Array<{ sql: string; params?: unknown[] }> = [];
    const records = bindAuthRecords({
      async query<T = Record<string, unknown>>(): Promise<T[]> {
        return [];
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        return null;
      },
      async run(): Promise<void> {},
      async compareAndSwapAdminSession(): Promise<boolean> {
        return false;
      },
      async compareAndSwapUserSession(): Promise<boolean> {
        return false;
      },
      async createSessionWithLimit(): Promise<void> {},
      async batch(statements: { sql: string; params?: unknown[] }[]): Promise<void> {
        batchStatements.push(...statements);
      },
      async batchWithLock(_lockKey: string | string[], statements: { sql: string; params?: unknown[] }[]): Promise<void> {
        batchStatements.push(...statements);
      },
    });
    await records.finalizeManagedUserUpdate({
      userId: 'u-1',
      expectedAuthRevision: 1,
      updates: { disabled: true, status: 'disabled' },
      contacts: [],
    });
    expect(batchStatements.some((s) => s.sql.includes('DELETE FROM _sessions'))).toBe(true);
  });
});
