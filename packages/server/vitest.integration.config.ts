import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { localCiTimeout } from './vitest-local-ci-timeout';

process.env.FLAREBASE_USE_TEST_CONFIG ??= '1';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.toml' },
      miniflare: {
        compatibilityDate: '2025-02-10',
        compatibilityFlags: ['nodejs_compat'],
        durableObjectsPersist: false,
        d1Persist: false,
        // File isolation is off. Keep schema probes independent of each
        // other and of both the primary DB and the admin rename fixture.
        d1Databases: {
          SCHEMA_ORDER_DB: { id: 'test-schema-order-d1-id' },
          SCHEMA_MIGRATION_DB: { id: 'test-schema-migration-d1-id' },
        },
        kvPersist: false,
        r2Persist: false,
        ratelimits: {
          TEST_RATE_LIMITER: {
            namespace_id: '1009',
            simple: { limit: 5, period: 10 },
          },
        },
      },
    }),
  ],
  test: {
    include: ['test/integration/**/*.test.ts'],
    exclude: ['test/integration/sdk-*.test.ts'],
    setupFiles: ['./test/integration/setup.ts'],
    fileParallelism: false,
    // Workers still report a handled request rejection to Vitest. The HTTP
    // response is what the tests assert, and that duplicate rejection would
    // otherwise fail the process after every negative-path test.
    dangerouslyIgnoreUnhandledErrors: true,
    retry: 1, // in-process retry는 DO invalidation에 무의미 — 프로세스 레벨 재시도 사용 (run-integration-shards.sh)
    testTimeout: localCiTimeout(30_000),
    hookTimeout: localCiTimeout(15_000),
  },
});
