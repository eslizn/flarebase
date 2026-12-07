---
sidebar_position: 3
---

# Deployment

The same FlareBase application uses the Workers runtime in three ways. Choose the host based on who owns the infrastructure and where state should live.

| Environment | How to start | State |
| --- | --- | --- |
| Local development | `npm run dev -- --env-file .env.local` | Isolated Wrangler/Miniflare state on your machine |
| Self-host (experimental) | [Official workerd Docker image](./workerd-self-host.md) | Named volume on your Docker host |
| Cloudflare Workers | `npm run flarebase -- deploy --env-file .env.worker` | Cloudflare-managed bindings |

## Cloudflare Workers

Deploy to Cloudflare Workers. For a file-based setup, copy the template and
fill in the private values before selecting the file:

```bash
cp .env.example .env.worker
npm run flarebase -- deploy --env-file .env.worker
```

To validate config and stage the Worker without creating resources or publishing, use `npm run deploy -- --dry-run --env-file .env.worker`. It does not verify live bindings or credentials. To deploy, omit `--dry-run`.

On first deploy, FlareBase automatically handles Cloudflare authentication:
1. Checks if you're logged in via `wrangler whoami`
2. Opens browser login if needed (no manual `wrangler login` required)
3. Detects your account ID and configures `wrangler.toml` automatically

For `release: true` deployments, the CLI also asks for a bootstrap admin email. If the deployed instance does not have any admin accounts yet, the CLI prompts for the first admin password and creates that account through a Service Key protected admin path instead of exposing a public browser setup form.

If your Worker uses a Cloudflare Custom Domain configured in `wrangler.toml`, pass its HTTPS origin to run the post-deploy checks and admin bootstrap on that domain. FlareBase verifies the domain's production binding in the authenticated Cloudflare account before using it.

```bash
npm run deploy -- --env-file .env.worker --bootstrap-admin-url https://api.example.com
```

**Requirements:** A Cloudflare account and access to the services used by your app. Costs, quotas, and backup retention depend on the account plan and the resource type. Refer to [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [D1 recovery](https://developers.cloudflare.com/d1/reference/time-travel/), and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

:::info R2 Storage
<div className="docs-badge-row">
  <span className="docs-badge docs-badge--free">Free Plan</span>
  <span className="docs-badge docs-badge--setup">Billing Setup</span>
</div>

If your deployment provisions R2, enable it in the Cloudflare Dashboard first: **R2 Object Storage → Get Started**.
:::

:::tip CI/CD
Run the CLI with Node.js 26 or newer. In Cloudflare Workers Builds, select Node.js 26 with `NODE_VERSION` or a project-root `.node-version` file. For non-interactive deployments, provide `CLOUDFLARE_API_TOKEN` as an environment variable.
:::

## Local Development

Use the project-pinned Wrangler and its Miniflare runtime for testing and hot reload, not as a production host. FlareBase prepares the bindings, assets, and private per-slot state before launching Wrangler. The generated project uses `wrangler.toml`, not the newer [`cf dev` workflow](https://developers.cloudflare.com/cf/wrangler/) with `cloudflare.config.ts`.

```bash
npm run flarebase -- dev --env-file .env.local
```

| Feature | Detail |
|---------|--------|
| Best for | Development and testing |
| Data | Local filesystem |
| Requirements | Node.js 26+ and the pinned Wrangler peer |

If your app defines a prebuilt frontend, see the [Static Frontend Guide](/docs/getting-started/static-frontend).

## Self-host with workerd

Use the [single-node workerd Docker template](./workerd-self-host.md) to run the bundled Worker without a Cloudflare account. Keep a separate state volume and a read-only runtime config; managed Cloudflare resources and Miniflare state are not interchangeable with it.

## Environment Variables

Copy the one `.env.example` for each instance that needs a private file.
Choose the file explicitly; the CLI does not scan the project for env files.
Keep development and deployed credentials independent.

### Edge (Cloudflare Workers)

```bash
cp .env.example .env.worker
# Fill in the runtime values for this instance, then deploy.
npm run flarebase -- deploy --env-file .env.worker
```

Or set secrets manually one at a time:

```bash
npm run flarebase -- secret set JWT_USER_SECRET
npm run flarebase -- secret set JWT_ADMIN_SECRET
```

:::info
`SERVICE_KEY` is auto-generated on first deploy — you don't need to set it manually. The deploy command uses that same key to create the first admin account if the project does not already have one.
:::

### Local Development

```bash
# Provide JWT secrets through the process environment or use --env-file .env.local
npm run flarebase -- dev
```
