---
sidebar_position: 3
---

# Deployment

Deploy the application to Cloudflare Workers. Use Wrangler and Miniflare for local development.

## Cloud Edge

Deploy to Cloudflare Workers. For a file-based setup, copy the template and
fill in the private values before selecting the file:

```bash
cp .env.example .env.worker
npm run flarebase -- deploy --env-file .env.worker
```

On first deploy, FlareBase automatically handles Cloudflare authentication:
1. Checks if you're logged in via `wrangler whoami`
2. Opens browser login if needed (no manual `wrangler login` required)
3. Detects your account ID and configures `wrangler.toml` automatically

For `release: true` deployments, the CLI also asks for a bootstrap admin email. If the deployed instance does not have any admin accounts yet, the CLI prompts for the first admin password and creates that account through a Service Key protected admin path instead of exposing a public browser setup form.

If your Worker uses a Cloudflare Custom Domain configured in `wrangler.toml`, pass its HTTPS origin to run the post-deploy checks and admin bootstrap on that domain. FlareBase verifies the domain's production binding in the authenticated Cloudflare account before using it.

```bash
npm run deploy -- --env-file .env.worker --bootstrap-admin-url https://api.example.com
```

| Feature | Detail |
|---------|--------|
| Cold start | ~0ms |
| Scaling | Automatic, global |
| Cost | Free to start (paid plan $5/mo for higher limits) |
| Storage egress | $0 |
| Backup | 30-day PITR |

**Requirements:** Cloudflare account. Core FlareBase services can start on the Cloudflare Free plan. For higher resource limits, upgrade to the Workers Paid plan ($5/month, account-level — covers all projects).

:::info R2 Storage
<div className="docs-badge-row">
  <span className="docs-badge docs-badge--free">Free Plan</span>
  <span className="docs-badge docs-badge--setup">Billing Setup</span>
</div>

If your app uses `storage` in `flarebase.config.ts`, you must enable R2 in the Cloudflare Dashboard first: **R2 Object Storage → Get Started**. R2 includes 10 GB of free usage, but Cloudflare still requires a one-time R2 subscription / billing activation before first use.
:::

:::tip CI/CD
For non-interactive environments, set `CLOUDFLARE_API_TOKEN` as an environment variable instead.
:::

## Local Development

Use Wrangler and Miniflare for local testing and hot reload, not as a production host.

```bash
npm run flarebase -- dev --env-file .env.local
```

| Feature | Detail |
|---------|--------|
| Best for | Development and testing |
| Data | Local filesystem |
| Requirements | Node.js 22+ and the pinned Wrangler peer |

If your app defines a prebuilt frontend, see the [Static Frontend Guide](/docs/getting-started/static-frontend).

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
