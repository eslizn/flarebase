import { expect, it } from 'vitest';
import { buildPublicUserData, sanitizeUser } from '../lib/auth-view.js';

it('separates client, admin, and public views from stored authentication state', () => {
  const record = {
    id: 'user', email: 'private@example.test', emailVisibility: 'private',
    passwordHash: 'fixture', authRevision: 2, authMutationId: 'fixture',
    appMetadata: '{"billing":"fixture"}', phoneVerified: 1,
  };
  const safe = sanitizeUser(record);
  expect(safe.phoneVerified).toBe(true);
  for (const key of ['passwordHash', 'appMetadata', 'authRevision', 'authMutationId']) {
    expect(safe).not.toHaveProperty(key);
  }
  expect(sanitizeUser(record, { includeAppMetadata: true }).appMetadata).toEqual({ billing: 'fixture' });
  expect(buildPublicUserData(record).email).toBeNull();
  expect(buildPublicUserData({ ...record, emailVisibility: 'public' }).email).toBe(record.email);
});
