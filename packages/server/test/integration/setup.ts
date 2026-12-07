import { env, SELF } from 'cloudflare:test';
import { beforeAll } from 'vitest';
import { resetSchemaInit } from '../../src/lib/cloudflare/database/auth-indexes.js';
import { _resetD1SchemaCache } from '../../src/lib/cloudflare/database/d1-schema-init.js';

// Inject the SELF Service Binding into globalThis so all integration tests can access it
// This allows tests to simply call (globalThis as any).SELF.fetch(...)
(globalThis as any).SELF = SELF;
(globalThis as any).env = env;

// Reset the module-level schemaInitialized flags before each test file.
// Ensures ensureAuthSchema() and ensureD1Schema() re-run if D1 state was cleared between files.
beforeAll(() => {
  resetSchemaInit();
  _resetD1SchemaCache();
});
