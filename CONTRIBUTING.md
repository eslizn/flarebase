# Contributing to FlareBase

Use the Node.js version in `.node-version` and the pnpm version in `package.json`.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test:unit
```

The server lives in `packages/server`, the SvelteKit admin dashboard in `packages/dashboard`, the tooling in `packages/cli`, and the JavaScript and TypeScript SDKs in `packages/sdk`. On a fresh checkout, create a disposable business project for the Worker and run the dashboard against it. From the workspace root after building:

```bash
pnpm flarebase init .tmp/workspace-dev --no-dev
# First start only: create an empty private env file without overwriting an existing one.
(umask 077; touch .tmp/workspace-dev/.env.local)
FLAREBASE_PROJECT_DIR=.tmp/workspace-dev npm run dev -- --env-file .env.local
```

The env file is relative to the selected project. If you already have a root `flarebase.config.ts`, you can omit `FLAREBASE_PROJECT_DIR`. Starting dev leaves existing state alone. To archive and reset the fixture’s current D1 store, stop dev and use the CLI’s `dev --reset-local-db` from that project with the same port and isolation settings. In an initialized consumer project, use `npm run dev -- --env-file .env.local` for the installed Worker with its bundled dashboard.

Run `pnpm --dir docs verify` and `pnpm --dir docs build` when changing user docs. See [SDK end-to-end tests](docs/development/sdk-e2e.md) for running the SDK suites against a local Worker.

Use the [1.0 design and release criteria](specs/flarebase/lean-core-plan.md) and [DO table design](specs/flarebase-do-tables/design.md) when changing deployment, package exports, or Git release generation. The release smoke runs the same candidate in Wrangler/Miniflare and the official workerd container, and builds an upload locally with Wrangler. Pass `--workerd` to `scripts/smoke-git-release.mjs` with a local Docker engine to include the standalone path.

Run the `FlareBase` workflow from `master` with `publish` enabled to publish the `latest` release of `@eslizn/flarebase` to GitHub Packages. Every push to `master` that passes full verification also publishes the prebuilt package under the `canary` dist-tag (`<version>-canary.<run>.g<sha>`). Publication requires green CI and, for `latest`, zero high or critical advisories in the candidate's production install. Each package includes `build-info.json` recording its exact source commit.

The separate `Workspace dependency audit` checks the full lockfile weekly and on demand. Its findings are reported separately from PR and push verification.
