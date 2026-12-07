import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

/**
 * E2E vitest config — requires wrangler dev --port 8688.
 *
 * Orchestrated by scripts/run-e2e.mjs in this directory.
 */
export default defineConfig({
  test: {
    include: ['test/**/*.e2e.test.ts'],
    environment: 'happy-dom',
    setupFiles: ['./test/setup-browser.ts'],
    hookTimeout: Number(process.env['VITEST_HOOK_TIMEOUT_MS'] || process.env['FLAREBASE_E2E_TIMEOUT_MS'] || '30000'),
    testTimeout: Number(process.env['VITEST_TEST_TIMEOUT_MS'] || process.env['FLAREBASE_E2E_TIMEOUT_MS'] || '30000'),
    env: {
      BASE_URL: process.env['BASE_URL'] || 'http://localhost:8688',
      SERVICE_KEY: process.env['SERVICE_KEY'] || process.env['FLAREBASE_SERVICE_KEY'] || 'test-service-key-for-admin',
      FLAREBASE_SERVICE_KEY: process.env['FLAREBASE_SERVICE_KEY'] || process.env['SERVICE_KEY'] || 'test-service-key-for-admin',
    },
  },
  resolve: {
    alias: {
      '@flarebase/core': resolve(__dirname, 'packages/core/src/index.ts'),
      '@flarebase/web': resolve(__dirname, 'packages/web/src/index.ts'),
      '@flarebase/admin': resolve(__dirname, 'packages/admin/src/index.ts'),
    },
  },
});
