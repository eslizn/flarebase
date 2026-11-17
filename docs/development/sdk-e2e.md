# Run SDK end-to-end tests locally

Use the repository's pinned Node.js and pnpm versions. Install dependencies and run `pnpm build` before running these commands from the repository root.

```bash
node scripts/run-with-services.mjs --server --mock-fcm --cwd packages/sdk/js -- pnpm run test:e2e
pnpm --dir packages/server run test:e2e
```

The helper starts a FlareBase test server on port 8688 and a mock Firebase Cloud Messaging server on port 9099. Each run uses disposable Worker state and cleans up its own processes and files. Run the commands sequentially or set distinct `FLAREBASE_TEST_PORT` and `MOCK_FCM_PORT` values for each run.

`packages/server/flarebase.test.config.ts` defines the test application and runs with `release: true`. Add callback URLs to `auth.allowedRedirectUrls` when extending auth redirect tests.

The server's end-to-end command runs the React Native SDK suite against a real local Worker. This exercises HTTP, database WebSocket reconnects, Room state updates, and simulated push delivery.

Run the dashboard suite served by the local Worker after building the workspace and installing Playwright's Chromium browser. Set `FLAREBASE_LIVE_API_PORT` if the default port 8788 is occupied.

```bash
pnpm --dir packages/dashboard exec playwright install chromium
pnpm --dir packages/dashboard run test:e2e:live
```

To also verify a candidate Git package with Docker Compose, pass `--docker-backup` to the release smoke test. It uses two disposable volumes and checks restored records and object bytes.

```bash
node scripts/smoke-git-release.mjs 'git+file:///absolute/path/to/staged-release#v0.5.0' --docker-backup
```
