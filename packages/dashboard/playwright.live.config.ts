import { defineConfig, devices } from '@playwright/test';

const port = process.env.FLAREBASE_LIVE_API_PORT ?? '8788';
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
	testDir: './e2e/live',
	timeout: 60_000,
	expect: {
		timeout: 10_000,
	},
	fullyParallel: false,
	workers: 1,
	retries: 0,
	reporter: 'list',
	use: {
		baseURL: origin,
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure',
		video: 'off',
	},
	projects: [
		{
			name: 'chromium',
			use: {
				...devices['Desktop Chrome'],
			},
		},
	],
	webServer: {
		command: 'exec ./scripts/start-live-worker.sh',
		url: `${origin}/admin/api/setup/status`,
		reuseExistingServer: false,
		timeout: 180_000,
		gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
	},
});
