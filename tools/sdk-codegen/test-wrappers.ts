#!/usr/bin/env tsx
/**
 * Client Wrapper Codegen Validation Test
 *
 * Validates:
 *   1. wrapper-config.json structure & integrity
 *   2. Every operationId in wrapper-config exists in openapi.json
 *   3. No duplicate wrapper method names within a group
 *   4. All 12 generated wrapper files exist
 *   5. Generated files contain expected class names and method counts
 *   6. Wrapper method names don't collide with core operationIds
 *   7. Reverse check: every client-tagged operationId is covered or explicitly excluded
 *   8. SDK integration: hand-written SDK code uses GeneratedDbApi from generated files
 *
 * Usage:
 *   npx tsx tools/sdk-codegen/test-wrappers.ts
 */

import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');

// ─── Load Files ─────────────────────────────────────────────────────────────

const config = JSON.parse(readFileSync(resolve(__dirname, 'config.json'), 'utf-8'));
const wrapperConfig = JSON.parse(readFileSync(resolve(__dirname, 'wrapper-config.json'), 'utf-8'));
const spec = JSON.parse(readFileSync(resolve(ROOT, config.specPath), 'utf-8'));

// Collect all operationIds from spec
const specOperationIds = new Set<string>();
for (const pathMethods of Object.values(spec.paths)) {
  for (const op of Object.values(pathMethods as Record<string, any>)) {
    if (op.operationId) specOperationIds.add(op.operationId);
  }
}

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${msg}`);
  }
}

function toPascalCase(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

// ─── Test 1: wrapper-config.json structure ──────────────────────────────────

console.log('\n🧪 Test 1: wrapper-config.json structure');

assert(typeof wrapperConfig.description === 'string', 'has description');
assert(typeof wrapperConfig.groups === 'object', 'has groups object');

const groupNames = Object.keys(wrapperConfig.groups);
assert(groupNames.length >= 3, `has at least 3 groups (got ${groupNames.length})`);
assert(groupNames.includes('auth'), 'has auth group');
assert(groupNames.includes('storage'), 'has storage group');
assert(groupNames.includes('analytics'), 'has analytics group');

for (const [name, group] of Object.entries(wrapperConfig.groups) as [string, any][]) {
  assert(Array.isArray(group.methods), `${name}.methods is array`);
  assert(group.methods.length > 0, `${name}.methods is non-empty`);
  for (const m of group.methods) {
    assert(typeof m.op === 'string' && m.op.length > 0, `${name}: method has op`);
    assert(typeof m.name === 'string' && m.name.length > 0, `${name}: method has name`);
  }
}

// ─── Test 2: operationId validation against openapi.json ────────────────────

console.log('🧪 Test 2: operationId mapping validation');

let totalMethods = 0;
for (const [groupName, group] of Object.entries(wrapperConfig.groups) as [string, any][]) {
  for (const m of group.methods) {
    assert(
      specOperationIds.has(m.op),
      `${groupName}.${m.name} → operationId '${m.op}' exists in spec`,
    );
    totalMethods++;
  }
}
assert(totalMethods > 0, `wrapper config defines methods (got ${totalMethods})`);

// ─── Test 3: no duplicate wrapper names within a group ──────────────────────

console.log('🧪 Test 3: no duplicate wrapper names');

for (const [groupName, group] of Object.entries(wrapperConfig.groups) as [string, any][]) {
  const names = new Set<string>();
  for (const m of group.methods) {
    assert(!names.has(m.name), `${groupName}: no duplicate name '${m.name}'`);
    names.add(m.name);
  }
  const ops = new Set<string>();
  for (const m of group.methods) {
    assert(!ops.has(m.op), `${groupName}: no duplicate op '${m.op}'`);
    ops.add(m.op);
  }
}

// ─── Test 4: generated wrapper files exist ──────────────────────────────────

console.log('🧪 Test 4: generated wrapper files exist');

const wrapperPaths = config.wrappers as Record<string, string>;
assert(typeof wrapperPaths.typescript === 'string', 'config defines the TypeScript wrapper path');

for (const [lang, relPath] of Object.entries(wrapperPaths)) {
  const fullPath = resolve(ROOT, relPath);
  assert(existsSync(fullPath), `${lang}: ${relPath} exists`);
}

// ─── Test 5: generated file content validation ─────────────────────────────

console.log('🧪 Test 5: generated file content validation');

// TypeScript
const tsContent = readFileSync(resolve(ROOT, wrapperPaths.typescript), 'utf-8');
assert(tsContent.includes('DO NOT EDIT'), 'TS: has DO NOT EDIT header');
assert(tsContent.includes('import type { GeneratedDbApi }'), 'TS: imports GeneratedDbApi');

for (const [groupName, group] of Object.entries(wrapperConfig.groups) as [string, any][]) {
  const className = `Generated${toPascalCase(groupName)}Methods`;
  assert(tsContent.includes(className), `TS: has ${className} class`);
  for (const m of group.methods) {
    assert(tsContent.includes(`async ${m.name}(`), `TS: has ${groupName} method ${m.name}`);
    assert(tsContent.includes(`this.core.${m.op}(`), `TS: ${m.name} delegates to core.${m.op}`);
  }
}

// ─── Test 6: cross-group name collision check ───────────────────────────────

console.log('🧪 Test 6: cross-group collision check');

const allWrapperNames = new Map<string, string>();
for (const [groupName, group] of Object.entries(wrapperConfig.groups) as [string, any][]) {
  for (const m of group.methods) {
    if (allWrapperNames.has(m.name)) {
      // Same name in different groups is OK (e.g. storage.delete vs auth.delete) since they're in different classes
      // But same name + same op would be weird
      assert(
        allWrapperNames.get(m.name) !== m.op,
        `cross-group: '${m.name}' doesn't map to same op in ${groupName} and elsewhere`,
      );
    }
    allWrapperNames.set(m.name, m.op);
  }
}

// ─── Test 7: reverse check — every client operationId covered ────────────────

console.log('🧪 Test 7: reverse coverage — every client operationId accounted for');

// Collect all operationIds that wrapper-config covers
const wrappedOps = new Set<string>();
for (const group of Object.values(wrapperConfig.groups) as any[]) {
  for (const m of group.methods) {
    wrappedOps.add(m.op);
  }
}

// Operations intentionally excluded from wrapper layer.
// Each must have a reason comment. When adding a new endpoint,
// you MUST either add it to wrapper-config.json or list it here.
const EXCLUDED_OPS: Record<string, string> = {
  // ── Client: DB/Table CRUD — exposed via TableRef/DbRef ──
  dbSingleCountRecords: 'TableRef API',
  dbSingleSearchRecords: 'TableRef API',
  dbSingleGetRecord: 'TableRef API',
  dbSingleUpdateRecord: 'TableRef API',
  dbSingleDeleteRecord: 'TableRef API',
  dbSingleListRecords: 'TableRef API',
  dbSingleInsertRecord: 'TableRef API',
  dbSingleBatchRecords: 'TableRef API',
  dbSingleBatchByFilter: 'TableRef API',
  dbSingleTransact: 'DbRef.transact() for single-instance databases',
  dbCountRecords: 'TableRef API',
  dbSearchRecords: 'TableRef API',
  dbGetRecord: 'TableRef API',
  dbUpdateRecord: 'TableRef API',
  dbDeleteRecord: 'TableRef API',
  dbListRecords: 'TableRef API',
  dbInsertRecord: 'TableRef API',
  dbBatchRecords: 'TableRef API',
  dbBatchByFilter: 'TableRef API',
  dbTransact: 'DbRef.transact() for dynamic database instances',
  // ── Client: Storage — binary or dedicated StorageClient ──
  uploadFile: 'binary upload via StorageClient',
  downloadFile: 'binary download via StorageClient',
  listFiles: 'StorageClient.list()',
  getUploadParts: 'multipart via StorageClient',
  uploadPart: 'multipart via StorageClient',
  // ── Client: OAuth — redirect-based ──
  oauthRedirect: 'browser redirect flow',
  oauthCallback: 'browser redirect flow',
  oauthCallbackPost: 'OAuth provider form_post callback',
  oauthExchange: 'auth SDK atomic callback-ticket exchange',
  oauthLinkStart: 'browser redirect flow',
  oauthLinkCallback: 'browser redirect flow',
  oauthLinkCallbackPost: 'OAuth provider form_post link callback',
  oauthLinkContinue: 'browser redirect flow continuation',
  oauthLinkComplete: 'auth SDK atomic link-ticket completion',
  getCaptchaChallenge: 'hosted native WebView challenge document',
  // ── Client: Realtime/Room — WebSocket protocol ──
  connectDatabaseSubscription: 'WebSocket protocol',
  checkDatabaseSubscriptionConnection: 'WebSocket readiness check',
  connectRoom: 'WebSocket protocol',
  checkRoomConnection: 'WebSocket readiness check',
  getRoomMetadata: 'Room SDK',
  getRoomSummary: 'Room SDK',
  getRoomSummaries: 'Room SDK',
  // ── Client: Auth — internal token ops ──
  authRefresh: 'internal token refresh',
  authGetIdentities: 'auth SDK direct HTTP',
  authDeleteIdentity: 'auth SDK direct HTTP',
  authRequestEmailVerification: 'auth SDK direct HTTP',
  authMfaRecoveryCodesRegenerate: 'auth SDK direct HTTP',
  // ── Client: Push — dedicated push SDK ──
  pushRegister: 'client push SDK',
  pushUnregister: 'client push SDK',
  pushTopicSubscribe: 'client push SDK',
  pushTopicUnsubscribe: 'client push SDK',
  // ── Client: System/Utility ──
  getHealth: 'system health',
  getConfig: 'system config',
  getSchema: 'schema introspection',
  // ── Admin API: auth management ──
  adminAuthGetUser: 'admin SDK',
  adminAuthUpdateUser: 'admin SDK',
  adminAuthDeleteUser: 'admin SDK',
  adminAuthListUsers: 'admin SDK',
  adminAuthCreateUser: 'admin SDK',
  adminAuthDeleteUserMfa: 'admin SDK',
  adminAuthSetClaims: 'admin SDK',
  adminAuthRevokeUserSessions: 'admin SDK',
  adminAuthImportUsers: 'admin SDK',
  // ── Admin API: services ──
  databaseLiveBroadcast: 'admin SDK (broadcast)',
  executeSql: 'admin SDK (raw SQL)',
  kvOperation: 'admin SDK (KV)',
  executeD1Query: 'admin SDK (D1)',
  vectorizeOperation: 'admin SDK (Vectorize)',
  // ── Admin API: push ──
  pushSend: 'admin SDK (push)',
  pushSendMany: 'admin SDK (push)',
  pushSendToToken: 'admin SDK (push)',
  pushSendToTopic: 'admin SDK (push)',
  pushBroadcast: 'admin SDK (push)',
  getPushLogs: 'admin SDK (push)',
  getPushTokens: 'admin SDK (push)',
  patchPushTokens: 'admin SDK (push)',
  putPushTokens: 'admin SDK (push)',
  // ── Admin API: analytics ──
  queryAnalytics: 'admin SDK (analytics)',
  queryCustomEvents: 'admin SDK (analytics)',
  // ── Admin Dashboard endpoints ──
  adminSetupStatus: 'admin dashboard',
  adminSetup: 'admin dashboard',
  adminLogin: 'admin dashboard',
  adminRefresh: 'admin dashboard',
  adminLogout: 'admin dashboard',
  adminResetPassword: 'admin dashboard',
  adminListTables: 'admin dashboard',
  adminGetTableRecords: 'admin dashboard',
  adminCreateTableRecord: 'admin dashboard',
  adminUpdateTableRecord: 'admin dashboard',
  adminDeleteTableRecord: 'admin dashboard',
  adminListUsers: 'admin dashboard',
  adminCreateUser: 'admin dashboard',
  adminUpdateUser: 'admin dashboard',
  adminDeleteUser: 'admin dashboard',
  adminGetUserProfile: 'admin dashboard',
  adminDeleteUserSessions: 'admin dashboard',
  adminCleanupAnon: 'admin dashboard',
  adminListBuckets: 'admin dashboard',
  adminListBucketObjects: 'admin dashboard',
  adminDeleteBucketObject: 'admin dashboard',
  adminGetSchema: 'admin dashboard',
  adminExportTable: 'admin dashboard',
  adminGetLogs: 'admin dashboard',
  adminGetMonitoring: 'admin dashboard',
  adminGetAnalytics: 'admin dashboard',
  adminGetOverview: 'admin dashboard',
  adminGetDevInfo: 'admin dashboard',
  adminExecuteSql: 'admin dashboard',
  adminImportTable: 'admin dashboard',
  adminRulesTest: 'admin dashboard',
  adminListFunctions: 'admin dashboard',
  adminGetConfigInfo: 'admin dashboard',
  adminGetRecentLogs: 'admin dashboard',
  adminGetAuthSettings: 'admin dashboard',
  adminDeleteUserMfa: 'admin dashboard',
  adminUploadFile: 'admin dashboard',
  adminGetPushTokens: 'admin dashboard',
  adminGetPushLogs: 'admin dashboard',
  adminTestPushSend: 'admin dashboard',
  adminGetUser: 'admin dashboard',
  adminGetBucketObject: 'admin dashboard',
  adminGetBucketStats: 'admin dashboard',
  adminCreateSignedUrl: 'admin dashboard',
  adminGetAnalyticsEvents: 'admin dashboard',
  adminListNamespaceInstances: 'admin dashboard',
  adminGetEmailTemplates: 'admin dashboard',
  adminSendPasswordReset: 'admin dashboard',
  adminListAdmins: 'admin dashboard',
  adminCreateAdmin: 'admin dashboard',
  adminDeleteAdmin: 'admin dashboard',
  adminChangePassword: 'admin dashboard',
  adminDestroyApp: 'admin dashboard',
  // ── Admin: Backup ──
  adminBackupListDOs: 'admin backup',
  adminBackupDumpDO: 'admin backup',
  adminBackupRestoreDO: 'admin backup',
  adminBackupDumpD1: 'admin backup',
  adminBackupRestoreD1: 'admin backup',
  adminBackupGetConfig: 'admin backup',
  adminBackupDumpData: 'admin backup',
  adminBackupRestoreData: 'admin backup',
  backupRestorePreflight: 'admin backup',
  backupListDOs: 'admin backup',
  backupGetConfig: 'admin backup',
  backupWipeDO: 'admin backup',
  backupDumpDO: 'admin backup',
  backupRestoreDO: 'admin backup',
  backupDumpD1: 'admin backup',
  backupRestoreD1: 'admin backup',
  backupCleanupPlugin: 'admin backup',
  backupDumpControlD1: 'admin backup',
  backupRestoreControlD1: 'admin backup',
  backupDumpStorage: 'admin backup',
  backupRestoreStorage: 'admin backup',
  backupResyncUsersPublic: 'admin backup',
  backupExportTable: 'admin backup',
  backupDumpData: 'admin backup',
  backupRestoreData: 'admin backup',
};

// Collect all client-tagged operationIds from spec
const clientOps = new Set<string>();
for (const [, methods] of Object.entries(spec.paths)) {
  for (const [, operation] of Object.entries(methods as Record<string, any>)) {
    const op = operation as any;
    if (op.operationId) {
      clientOps.add(op.operationId);
    }
  }
}

const uncovered: string[] = [];
for (const opId of clientOps) {
  if (!wrappedOps.has(opId) && !EXCLUDED_OPS[opId]) {
    uncovered.push(opId);
  }
}

assert(
  uncovered.length === 0,
  `all operationIds covered — uncovered: [${uncovered.join(', ')}]`,
);

const multiplyAccounted = Object.keys(EXCLUDED_OPS).filter((opId) => wrappedOps.has(opId));
assert(
  multiplyAccounted.length === 0,
  `operationIds must be either wrapped or excluded, never both — duplicates: [${multiplyAccounted.join(', ')}]`,
);

// Also verify excluded ops are real operationIds (catch stale entries)
for (const opId of Object.keys(EXCLUDED_OPS)) {
  assert(
    clientOps.has(opId),
    `EXCLUDED_OPS '${opId}' exists in openapi.json (not stale)`,
  );
}

console.log(`  ℹ️  ${wrappedOps.size} wrapped + ${Object.keys(EXCLUDED_OPS).length} excluded = ${wrappedOps.size + Object.keys(EXCLUDED_OPS).length} total (spec has ${clientOps.size})`);

// ─── Test 8: SDK integration — hand-written code uses GeneratedDbApi ─────────

console.log('🧪 Test 8: SDK integration — GeneratedDbApi wired into hand-written code');

// For each language, verify the hand-written SDK code imports/uses GeneratedDbApi.
// This guarantees the generated Core layer is actually connected.
// Pattern can be any of: GeneratedDbApi, DefaultDbApi, api_core, api-core
// because some SDKs use the implementation class or re-export the module.
const sdkIntegrationChecks: Array<{
  lang: string;
  file: string;
  patterns: string[]; // at least one must match
}> = [
  // JS/TS
  { lang: 'JS/web-auth', file: 'packages/sdk/js/packages/web/src/auth.ts', patterns: ['GeneratedDbApi'] },
  { lang: 'JS/web-client', file: 'packages/sdk/js/packages/web/src/client.ts', patterns: ['GeneratedDbApi', 'DefaultDbApi', 'generated'] },
  { lang: 'JS/core-storage', file: 'packages/sdk/js/packages/core/src/storage.ts', patterns: ['GeneratedDbApi'] },
  // React Native
  { lang: 'ReactNative', file: 'packages/sdk/react-native/src/client.ts', patterns: ['GeneratedDbApi', 'DefaultDbApi'] },
];

for (const check of sdkIntegrationChecks) {
  const fullPath = resolve(ROOT, check.file);
  if (!existsSync(fullPath)) {
    assert(false, `${check.lang}: file exists — ${check.file}`);
    continue;
  }
  const content = readFileSync(fullPath, 'utf-8');
  const matched = check.patterns.some(p => content.includes(p));
  assert(
    matched,
    `${check.lang}: ${check.file} uses one of [${check.patterns.join(', ')}]`,
  );
}

// ─── Test 9: OAuth inputless-call compatibility ─────────────────────────────

console.log('🧪 Test 9: OAuth generated Core preserves legacy inputless calls');

const languageConfig = config.languages as Record<string, { core?: string; core_header?: string }>;
function readGeneratedCore(language: string): string {
  const entry = languageConfig[language];
  const relativePath = entry.core ?? entry.core_header;
  if (!relativePath) return '';
  return readFileSync(resolve(ROOT, relativePath), 'utf-8');
}

const oauthCompatChecks: Array<{ language: string; patterns: string[] }> = [
  {
    language: 'typescript',
    patterns: [
      'oauthRedirect(provider: string, query?: Record<string, string>)',
      'oauthLinkStart(provider: string, body?: unknown)',
      "query === undefined",
      "body === undefined",
    ],
  },
];

for (const check of oauthCompatChecks) {
  const content = readGeneratedCore(check.language);
  for (const pattern of check.patterns) {
    assert(content.includes(pattern), `${check.language}: generated Core contains '${pattern}'`);
  }
}

// ─── Summary ────────────────────────────────────────────────────────────────

console.log(`\n${'═'.repeat(60)}`);
if (failed === 0) {
  console.log(`✅ All ${passed} assertions passed.`);
  process.exit(0);
} else {
  console.log(`❌ ${failed} failed, ${passed} passed.`);
  process.exit(1);
}
