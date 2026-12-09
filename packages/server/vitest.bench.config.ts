import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { localCiTimeout } from './vitest-local-ci-timeout';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: './wrangler.bench.toml',
      },
    }),
  ],
  test: {
    include: ['bench/**/*.bench.ts', 'test/bench/**/*.bench.ts'],
    testTimeout: localCiTimeout(120_000),
  },
});
