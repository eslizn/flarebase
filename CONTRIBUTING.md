# Contributing to FlareBase

Use the Node.js version in `.node-version` and the pnpm version in `package.json`.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test:unit
```

The server lives in `packages/server`, the SvelteKit admin dashboard in `packages/dashboard`, the tooling in `packages/cli`, and the JavaScript and TypeScript SDKs in `packages/sdk`. Run `pnpm dev` from the workspace to start the Worker and the dashboard development server. In an initialized consumer project, run `npm run dev` to start the installed Worker with the bundled dashboard.

Run `pnpm --dir docs verify` and `pnpm --dir docs build` when changing user docs. See [SDK end-to-end tests](docs/development/sdk-e2e.md) for running the SDK suites against a local Worker.

Use the [1.0 design and release criteria](specs/flarebase/lean-core-plan.md) and [DO table design](specs/flarebase-do-tables/design.md) when changing deployment, package exports, or Git release generation. The release smoke runs the same candidate in Wrangler/Miniflare and the official workerd container, and builds an upload locally with Wrangler. Pass `--workerd` to `scripts/smoke-git-release.mjs` with a local Docker engine to include the standalone path.
