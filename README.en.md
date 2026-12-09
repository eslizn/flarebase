<p align="center"><a href="README.md">中文</a> · <strong>English</strong></p>

<p align="center">
  <img src="docs/static/img/logo-icon.svg" width="80" height="80" alt="FlareBase logo">
</p>

<h1 align="center">FlareBase</h1>

<p align="center"><strong>TypeScript backend for Cloudflare Workers</strong></p>

**[Quickstart](#quickstart)** · [Docs](docs/docs/index.mdx) · [Deployment](docs/docs/getting-started/deployment.md) · [Self-host](examples/workerd-self-host/README.md)

Write the data model, access rules, and server logic in the project, then connect Web or mobile clients with the SDK. FlareBase ships the Worker, CLI, SDKs, and `/admin` dashboard in one `@eslizn/flarebase` package, so the same application code can run locally, on managed Workers, or in a workerd container you operate.

## Capabilities

| Capability | What you can do |
| --- | --- |
| **Data and access** | Define tables, access rules, and lifecycle hooks in TypeScript. Business tables use the primary D1 database by default. A table that needs its own storage can use a SQLite Durable Object. Both kinds share the API and SDKs. |
| **Identity and sessions** | Add email/password, OAuth, or anonymous sign-in, and manage users, sessions, and server keys. |
| **Realtime** | Subscribe to table and record changes, or use Room to sync room state and online members and to send live signals. |
| **Files and server logic** | Store uploads in R2 and control access. Run server functions from HTTP, schedules, data changes, or auth events. |
| **Admin dashboard** | Browse data and manage users and files at `/admin`. During local development, edit the table schema from the UI. |

## Quickstart

**Prepare:** Node.js 26+ and Git. Put a GitHub Packages read token in `~/.npmrc` (`//npm.pkg.github.com/:_authToken=<PAT_with_read:packages>`), and add `@eslizn:registry=https://npm.pkg.github.com` to the business project's `.npmrc`. Do not install the `master` source branch, and do not install an unauthorized package of the same name from the public npm registry.

**1. Install.** Merge these dependencies into the business project's `package.json` (`"canary"` tracks the latest `master` preview; a release uses its semver):

```json
{
  "dependencies": {
    "@eslizn/flarebase": "canary"
  },
  "devDependencies": {
    "wrangler": "4.172.1"
  }
}
```

**2. Initialize and start.**

```bash
npm install
node --input-type=module -e 'import { run } from "@eslizn/flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
cp .env.example .env.local
npm run dev -- --env-file .env.local
```

Open the [admin dashboard](http://localhost:8787/admin) or the [health check](http://localhost:8787/api/health). The dev server uses Miniflare and fills missing local JWT secrets in the private env file you select. Do not commit that file. After `package-lock.json` is committed, teammates and CI can reproduce the install with `npm ci`.

## From one table to an app

Add `posts` under `database.tables` in `flarebase.config.ts` and keep the existing config. With `release: true`, these rules allow public reads and require a signed-in user for writes.

```typescript
posts: {
  schema: { title: { type: 'string', required: true } },
  access: { read: true, insert: (auth) => auth !== null },
},
```

Read it from a web app:

```typescript
import { createClient } from '@eslizn/flarebase/web';

const client = createClient('http://localhost:8787');
const { items } = await client.table('posts')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();
```

The same dependency also provides `@eslizn/flarebase/admin` (trusted servers), `@eslizn/flarebase/ssr` (server sessions), `@eslizn/flarebase/auth-ui-react` (React auth UI), and `@eslizn/flarebase/react-native` (mobile). An SDK-only project does not need Wrangler. See the [SDK guide](docs/docs/sdks/overview.md).

## Three ways to run

| Mode | Use it for | Entry |
| --- | --- | --- |
| **Local · Miniflare** | Hot reload, debugging, and isolated tests, without reading or writing production data | `npm run dev -- --env-file .env.local` |
| **Managed · Cloudflare Workers** | Cloudflare-managed bindings, deployed by the CLI | `npm run deploy -- --env-file .env.worker` |
| **Self-host · workerd (experimental)** | A single-machine container you operate, with state on a Docker volume | [Official workerd image template](examples/workerd-self-host/README.md) |

For a standard Cloudflare deployment, set `release: true` and provide application secrets through a private env file or Workers Secrets. `--dry-run` previews the Worker and does not publish it. Self-hosting is not a CLI deploy target and does not include every Cloudflare-managed service. Read the [migration guide](docs/docs/guides/migration.md) before leaving 0.5.

## Contributing and releases

See the [contributor guide](CONTRIBUTING.md) and [changelog](CHANGELOG.md). Contributors can run `pnpm install --frozen-lockfile`, `pnpm build`, and `pnpm test:unit`. Maintainers stage a candidate package with `pnpm release:stage <empty-directory>`.

After each push to `master` passes full CI, including Miniflare, the workerd container, and a packed-install smoke test, the workflow publishes the prebuilt `@eslizn/flarebase` package to the GitHub Packages `canary` dist-tag. Manually running the `FlareBase` workflow with `publish` selected publishes the `latest` release, then checks a credentialed install that does not use the source tree. `build-info.json` inside the package records the source commit.

## License

FlareBase is based on the [EdgeBase v0.5.0](https://github.com/edge-base/edgebase/releases/tag/v0.5.0) source snapshot `7e621cb69fd1d6d2bd697e29e9ea1f5394b50733` and keeps its MIT license and copyright notice. See [LICENSE](LICENSE).
