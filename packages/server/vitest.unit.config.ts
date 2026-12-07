import { defineConfig } from 'vitest/config';
import { localCiTimeout } from './vitest-local-ci-timeout';

export default defineConfig({
  test: {
    include: ['src/__tests__/**/*.test.{ts,mjs}'],
    environment: 'node',
    testTimeout: localCiTimeout(5_000),
    hookTimeout: localCiTimeout(10_000),
    // No retry for unit tests — deterministic by nature
    coverage: {
      provider: 'v8',
      include: ['src/lib/**/*.ts'],
      // Exclude lib files that do not have dedicated tests yet.
      // Mirror UNTESTED_LIBS in meta-export-coverage.test.ts.
      exclude: [
        'src/lib/analytics-adapter.ts',
        'src/lib/analytics-query.ts',
        'src/lib/cron.ts',
        'src/lib/d1-handler.ts', // Covered by Worker integration tests.
        'src/lib/email-templates.ts',
        'src/lib/functions.ts',
        'src/lib/log-writer.ts',
        'src/lib/password-policy.ts',
        'src/lib/push-token.ts',
        'src/lib/route-parser.ts',
      ],
      thresholds: {
        // Baseline: enforce that coverage does not regress.
        // Increase these as untested code paths get covered.
        branches: 80,
        functions: 60,
        lines: 50,
      },
    },
  },
});
