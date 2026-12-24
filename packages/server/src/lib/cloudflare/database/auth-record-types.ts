export interface UserPublicData {
  email?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  role?: string;
  isAnonymous?: boolean | number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserInput {
  userId: string;
  email: string | null;
  passwordHash: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  emailVisibility?: string;
  role?: string;
  verified?: boolean;
  locale?: string;
  customClaims?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  appMetadata?: Record<string, unknown> | null;
}

export interface UpdateUserInput {
  email?: string;
  passwordHash?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  emailVisibility?: string;
  role?: string;
  verified?: boolean | number;
  isAnonymous?: boolean | number;
  customClaims?: Record<string, unknown> | string | null;
  phone?: string | null;
  phoneVerified?: boolean | number;
  metadata?: Record<string, unknown> | string | null;
  appMetadata?: Record<string, unknown> | string | null;
  disabled?: boolean | number;
  status?: string;
  locale?: string;
}

export interface CreateSessionInput {
  id: string;
  userId: string;
  refreshToken: string;
  expiresAt: string;
  metadata?: string | null;
  previousRefreshToken?: string | null;
  rotatedAt?: string | null;
}

export interface CreateOAuthAccountInput {
  id: string;
  userId: string;
  provider: string;
  providerUserId: string;
}

export interface FinalizeOAuthIdentityInput {
  oauthAccount: CreateOAuthAccountInput;
  oauthReservationId: string;
  emailReservation?: {
    email: string;
    userId: string;
    reservationId: string;
  };
  user:
    | { mode: 'create'; input: CreateUserInput }
    | { mode: 'update'; userId: string; updates: UpdateUserInput; expectedAuthRevision: number };
  deleteAnonymousIndex?: boolean;
  revokeSessionsOnUpgrade?: boolean;
}

export interface FinalizeOAuthIdentityResult {
  /** True only when this committed transaction inserted the user row. */
  created: boolean;
}

export interface DeleteOAuthIdentityInput {
  accountId: string;
  userId: string;
  provider: string;
  providerUserId: string;
  remainingMethodGuard?: RemainingMethodGuard;
}

export interface RemainingMethodGuard {
  independentMethodCount: number;
  includePasskeys: boolean;
  expectedAuthRevision: number;
}

export interface FinalizeContactIdentityInput {
  userId: string;
  expectedAuthRevision: number;
  value: string;
  reservationId: string;
  updates: UpdateUserInput;
  previousValue?: string | null;
  deleteAnonymousIndex?: boolean;
  revokeSessionsOnUpgrade?: boolean;
}

export interface ManagedContactChange {
  kind: 'email' | 'phone';
  previousValue: string | null;
  nextValue: string | null;
  reservationId?: string;
}

export interface FinalizeManagedUserUpdateInput {
  userId: string;
  expectedAuthRevision: number;
  updates: UpdateUserInput;
  contacts: ManagedContactChange[];
}

export interface FinalizeManagedUserCreationInput {
  user: CreateUserInput;
  emailReservationId: string;
}

export interface CreateEmailTokenInput {
  token: string;
  userId: string;
  type: string;
  expiresAt: string;
}

export interface IssueAuthChallengeInput {
  kind: string;
  lookupKey: string;
  userId?: string | null;
  subject?: string | null;
  secretHash?: string | null;
  payload?: string | null;
  ttlSeconds?: number;
  maxAttempts?: number;
  replaceUserKind?: boolean;
}

export interface AuthChallengeRecord {
  key: string;
  kind: string;
  userId: string | null;
  subject: string | null;
  secretHash: string | null;
  payload: string | null;
  attempts: number;
  maxAttempts: number;
  expiresAt: string;
  createdAt: string;
}

export interface FinalizeAnonymousPhoneUpgradeInput {
  userId: string;
  expectedAuthRevision: number;
  phone: string;
  previousPhone?: string | null;
  reservationId: string;
  challengeKey: string;
  challengeSecretHash: string;
  encryptedCompletion: string;
  completionExpiresAt: string;
  replacementSession: CreateSessionInput;
}

export interface FinalizeAnonymousEmailUpgradeInput {
  userId: string;
  initiatingSessionId: string;
  expectedAuthRevision: number;
  email: string;
  previousEmail?: string | null;
  passwordHash: string;
  reservationId: string;
  passwordProof: string;
  encryptedCompletion: string;
  completionExpiresAt: string;
  replacementSession: CreateSessionInput;
}

export interface CreateMfaFactorInput {
  id: string;
  userId: string;
  type?: string;
  secret: string;
}

export interface CreateWebAuthnCredentialInput {
  id: string;
  userId: string;
  credentialId: string;
  credentialPublicKey: string;
  counter?: number;
  transports?: string | null;
}

export interface CreatePasskeyIdentityInput extends CreateWebAuthnCredentialInput {
  userId: string;
  registrationChallenge?: string;
}

export type WebAuthnChallengeKind = 'registration' | 'authentication';

export interface WebAuthnChallengeRecord {
  challenge: string;
  kind: WebAuthnChallengeKind;
  userId: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface CompletePasskeyAuthenticationInput {
  challenge: string;
  credentialId: string;
  userId: string;
  expectedCounter: number;
  newCounter: number;
}

export interface DeviceInfo {
  deviceId: string;
  token: string;
  platform: string;
  updatedAt: string;
  /** Device info — name, OS version, app version, locale. */
  deviceInfo?: {
    name?: string;
    osVersion?: string;
    appVersion?: string;
    locale?: string;
  };
  /** Developer custom metadata (≤1KB JSON). */
  metadata?: Record<string, unknown>;
}

/** Authentication records and atomic transitions. No database statement methods. */
export interface AuthRecords {
  ensureAuthSchema(): Promise<void>;
  lookupEmail(email: string): Promise<{ userId: string; shardId: number } | null>;
  registerEmailPending(email: string, userId: string, reservationId?: string): Promise<string>;
  confirmEmail(email: string, userId: string, reservationId: string): Promise<void>;
  deleteEmailPending(email: string, userId: string, reservationId: string): Promise<boolean>;
  deleteEmail(email: string): Promise<void>;
  deleteEmailForUser(email: string, userId: string): Promise<void>;
  lookupOAuth(provider: string, providerUserId: string): Promise<{ userId: string; shardId: number } | null>;
  registerOAuthPending(provider: string, providerUserId: string, userId: string, reservationId?: string): Promise<string>;
  confirmOAuth(provider: string, providerUserId: string, userId: string, reservationId: string): Promise<void>;
  deleteOAuthPending(provider: string, providerUserId: string, userId: string, reservationId: string): Promise<boolean>;
  deleteOAuth(provider: string, providerUserId: string): Promise<void>;
  registerAnonPending(userId: string): Promise<void>;
  confirmAnon(userId: string): Promise<void>;
  deleteAnon(userId: string): Promise<void>;
  batchDeleteAnon(userIds: string[]): Promise<void>;
  getAdminByEmail(email: string): Promise<{ id: string; email: string; passwordHash: string; createdAt: string; updatedAt: string } | null>;
  getAdminById(id: string): Promise<{ id: string; email: string; passwordHash: string; createdAt: string; updatedAt: string } | null>;
  adminExists(): Promise<boolean>;
  createAdmin(id: string, email: string, passwordHash: string): Promise<void>;
  createFirstAdmin(id: string, email: string, passwordHash: string): Promise<boolean>;
  getAdminSession(refreshToken: string): Promise<{ id: string; adminId: string; refreshToken: string; expiresAt: string; createdAt: string } | null>;
  getAdminSessionById(sessionId: string): Promise<{ id: string; adminId: string; refreshToken: string; expiresAt: string; createdAt: string } | null>;
  createAdminSession(id: string, adminId: string, refreshToken: string, expiresAt: string): Promise<void>;
  rotateAdminSession(
    sessionId: string,
    currentRefreshToken: string,
    nextRefreshToken: string,
    expiresAt: string,
  ): Promise<boolean>;
  deleteAdminSession(sessionId: string): Promise<void>;
  listAdmins(): Promise<Array<{ id: string; email: string; createdAt: string; updatedAt: string }>>;
  deleteAdmin(id: string): Promise<boolean>;
  updateAdminPassword(id: string, passwordHash: string): Promise<void>;
  listUserMappings(limit: number, offset: number): Promise<{ mappings: { userId: string; shardId: number }[]; total: number }>;
  searchUserMappingsByEmail(emailQuery: string, limit: number, offset: number): Promise<{ mappings: { userId: string; shardId: number }[]; total: number }>;
  countUsers(): Promise<number>;
  lookupPhone(phone: string): Promise<{ userId: string; shardId: number } | null>;
  registerPhonePending(phone: string, userId: string, reservationId?: string): Promise<string>;
  confirmPhone(phone: string, userId: string, reservationId: string): Promise<void>;
  deletePhonePending(phone: string, userId: string, reservationId: string): Promise<boolean>;
  deletePhone(phone: string): Promise<void>;
  deletePhoneForUser(phone: string, userId: string): Promise<void>;
  lookupPasskey(credentialId: string): Promise<{ userId: string; shardId: number } | null>;
  registerPasskey(credentialId: string, userId: string): Promise<void>;
  deletePasskey(credentialId: string): Promise<void>;
  deletePasskeysByUser(userId: string): Promise<void>;
  upsertUserPublic(userId: string, data: UserPublicData): Promise<void>;
  deleteUserPublic(userId: string): Promise<void>;
  batchDeleteUserPublic(userIds: string[]): Promise<void>;
  listUsersPublic(limit: number, offset: number): Promise<{ users: Record<string, unknown>[]; total: number }>;

  createUser(input: CreateUserInput): Promise<Record<string, unknown>>;
  createAnonymousUser(userId: string): Promise<Record<string, unknown>>;
  getUserById(userId: string): Promise<Record<string, unknown> | null>;
  getUserByEmail(email: string): Promise<Record<string, unknown> | null>;
  getUserByPhone(phone: string): Promise<Record<string, unknown> | null>;
  updateUser(userId: string, updates: UpdateUserInput): Promise<Record<string, unknown> | null>;
  deleteUserCascade(userId: string): Promise<{
  email: string | null;
  phone: string | null;
  oauthAccounts: Array<{ provider: string; providerUserId: string }>;
  }>;
  deleteProvisionalUser(userId: string): Promise<void>;
  listUsers(limit: number, offset: number): Promise<{ users: Record<string, unknown>[]; total: number }>;
  batchGetUsers(userIds: string[]): Promise<Record<string, unknown>[]>;
  createSession(input: CreateSessionInput, maxSessions?: number): Promise<Record<string, unknown>>;
  getSessionByRefreshToken(token: string, userId: string): Promise<{ session: Record<string, unknown>; matchType: 'current' | 'previous' } | null>;
  rotateRefreshToken(
    sessionId: string,
    newRefreshToken: string,
    oldRefreshToken: string,
    newExpiresAt: string,
  ): Promise<boolean>;
  deleteSession(sessionId: string): Promise<void>;
  deleteSessionByRefreshToken(refreshToken: string): Promise<void>;
  findSessionUserByRefreshToken(refreshToken: string): Promise<string | null>;
  deleteAllUserSessions(userId: string): Promise<void>;
  listUserSessions(userId: string): Promise<Array<{
  id: string;
  createdAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  lastActiveAt: string | null;
  }>>;
  deleteSessionForUser(sessionId: string, userId: string): Promise<void>;
  cleanExpiredSessions(): Promise<void>;
  cleanExpiredSessionsForUser(userId: string): Promise<void>;
  evictOldestSessions(userId: string, maxSessions: number): Promise<void>;
  createOAuthAccount(input: CreateOAuthAccountInput): Promise<void>;
  finalizeOAuthIdentity(input: FinalizeOAuthIdentityInput): Promise<FinalizeOAuthIdentityResult>;
  deleteOAuthIdentity(input: DeleteOAuthIdentityInput): Promise<void>;
  finalizeEmailIdentity(input: FinalizeContactIdentityInput): Promise<void>;
  finalizePhoneIdentity(input: FinalizeContactIdentityInput): Promise<void>;
  finalizeAnonymousEmailUpgrade(input: FinalizeAnonymousEmailUpgradeInput): Promise<void>;
  finalizeAnonymousPhoneUpgrade(input: FinalizeAnonymousPhoneUpgradeInput): Promise<void>;
  finalizeManagedUserCreation(input: FinalizeManagedUserCreationInput): Promise<void>;
  finalizeManagedUserUpdate(input: FinalizeManagedUserUpdateInput): Promise<void>;
  getOAuthAccount(provider: string, providerUserId: string): Promise<Record<string, unknown> | null>;
  listOAuthAccounts(userId: string): Promise<Record<string, unknown>[]>;
  deleteOAuthAccount(id: string): Promise<void>;
  deleteOAuthAccountByProvider(provider: string, providerUserId: string): Promise<void>;
  issueAuthChallenge(input: IssueAuthChallengeInput): Promise<void>;
  getAuthChallenge(kind: string, lookupKey: string): Promise<AuthChallengeRecord | null>;
  getPhoneLinkUpgradeCompletion(phone: string): Promise<AuthChallengeRecord | null>;
  getEmailLinkUpgradeCompletion(userId: string, email: string): Promise<AuthChallengeRecord | null>;
  recordAuthChallengeFailure(kind: string, lookupKey: string): Promise<{ attempts: number; maxAttempts: number } | null>;
  consumeAuthChallenge(kind: string, lookupKey: string): Promise<AuthChallengeRecord | null>;
  createEmailToken(input: CreateEmailTokenInput): Promise<void>;
  replaceEmailToken(input: CreateEmailTokenInput): Promise<void>;
  consumeEmailToken(token: string, type: string): Promise<Record<string, unknown> | null>;
  getEmailToken(token: string): Promise<Record<string, unknown> | null>;
  getEmailTokenByType(token: string, type: string): Promise<Record<string, unknown> | null>;
  deleteEmailToken(token: string): Promise<void>;
  deleteEmailTokensByUserAndType(userId: string, type: string): Promise<void>;
  deleteEmailTokensByUser(userId: string): Promise<void>;
  createMfaFactor(input: CreateMfaFactorInput): Promise<Record<string, unknown>>;
  getMfaFactor(factorId: string): Promise<Record<string, unknown> | null>;
  getMfaFactorForUser(factorId: string, userId: string, type?: string): Promise<Record<string, unknown> | null>;
  getMfaFactorByUser(userId: string, type?: string, verifiedOnly?: boolean): Promise<Record<string, unknown> | null>;
  listMfaFactors(userId: string): Promise<Array<{ id: string; type: string; verified: boolean; createdAt: string }>>;
  listVerifiedMfaFactors(userId: string): Promise<Array<{ id: string; type: string }>>;
  verifyMfaFactor(factorId: string): Promise<void>;
  verifyMfaFactorWithTotpCounter(
    input: { factorId: string; userId: string; replayScope: string; counter: number },
  ): Promise<void>;
  completeMfaTotpChallenge(
    input: { ticket: string; userId: string; replayScope: string; counter: number },
  ): Promise<void>;
  updateMfaFactorSecret(factorId: string, secret: string): Promise<void>;
  consumeTotpReplayCounter(
    input: { userId: string; replayScope: string; counter: number },
  ): Promise<void>;
  deleteMfaFactor(factorId: string): Promise<void>;
  deleteAllMfaFactors(userId: string): Promise<void>;
  deleteUnverifiedMfaFactors(userId: string, type?: string): Promise<void>;
  disableMfa(userId: string): Promise<void>;
  createRecoveryCodes(userId: string, codes: Array<{ id: string; codeHash: string }>): Promise<void>;
  replaceRecoveryCodes(userId: string, codes: Array<{ id: string; codeHash: string }>): Promise<void>;
  listRecoveryCodes(userId: string): Promise<Record<string, unknown>[]>;
  useRecoveryCode(codeId: string): Promise<void>;
  completeMfaRecoveryChallenge(input: { ticket: string; userId: string; recoveryCodeId: string }): Promise<void>;
  storeWebAuthnChallenge(input: {
    challenge: string;
    kind: WebAuthnChallengeKind;
    userId?: string | null;
    ttlSeconds?: number;
  }): Promise<void>;
  getWebAuthnChallenge(challenge: string, kind: WebAuthnChallengeKind): Promise<WebAuthnChallengeRecord | null>;
  completePasskeyAuthentication(input: CompletePasskeyAuthenticationInput): Promise<void>;
  createWebAuthnCredential(input: CreateWebAuthnCredentialInput): Promise<Record<string, unknown>>;
  createPasskeyIdentity(input: CreatePasskeyIdentityInput): Promise<Record<string, unknown>>;
  getWebAuthnCredential(credentialId: string): Promise<Record<string, unknown> | null>;
  listWebAuthnCredentials(userId: string): Promise<Array<{
  id: string;
  credentialId: string;
  credentialPublicKey: string;
  counter: number;
  transports: string | null;
  createdAt: string;
  }>>;
  updateWebAuthnCounter(credentialId: string, counter: number): Promise<void>;
  deleteWebAuthnCredential(credentialId: string, userId?: string): Promise<void>;
  deletePasskeyIdentity(
    credentialId: string,
    userId: string,
    remainingMethodGuard?: RemainingMethodGuard,
  ): Promise<void>;
  cleanStaleAnonymousAccounts(retentionDays: number): Promise<string[]>;

  getDevicesForUser(userId: string): Promise<DeviceInfo[]>;
  getDevicesForUsers?(userIds: string[]): Promise<Array<DeviceInfo & { userId: string }>>;
  registerToken(
    userId: string,
    deviceId: string,
    token: string,
    platform: string,
    deviceInfo?: DeviceInfo['deviceInfo'],
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  unregisterToken(userId: string, deviceId: string): Promise<void>;
  removeInvalidToken(userId: string, deviceId: string, token: string): Promise<boolean>;
  updateDeviceMetadata(userId: string, deviceId: string, metadata: Record<string, unknown>): Promise<boolean>;

  listCanonicalUserIdsByPhone(phone: string): Promise<{ id: string }[]>;
  getCanonicalUserIdByEmail(email: string): Promise<{ id: string } | null>;
  getActiveReplacementSession(sessionId: string, userId: string, now: string): Promise<Record<string, unknown> | null>;
  findSessionRecord(sessionId: string): Promise<Record<string, unknown> | null>;
  getSessionOwner(sessionId: string): Promise<Record<string, unknown> | null>;
  findActiveSessionId(sessionId: string, userId: string, now: string): Promise<{ id: string } | null>;
  recordLastSignedIn(userId: string, now: string): Promise<void>;
  getPublicProfile(userId: string): Promise<Record<string, unknown> | null>;
  deleteManagedUserRecords(userId: string): Promise<void>;
}
