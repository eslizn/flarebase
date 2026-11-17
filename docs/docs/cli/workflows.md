---
sidebar_position: 1
---

# CLI Workflows

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

This page is organized by real tasks instead of by command name.

## 1. Scaffold And Run Locally

Install and initialize the private Git package with the [Quickstart](/docs/getting-started/quickstart).

~~~bash
npm run dev
~~~

By default, local dev runs the API on `http://localhost:8787`. The Admin Dashboard is available at `http://localhost:8787/admin`, and `--open` will open it in your browser automatically.

Common `dev` patterns:

```bash
npm run flarebase -- dev --port 8787
npm run flarebase -- dev --host 0.0.0.0
npm run flarebase -- dev --isolated
npm run flarebase -- dev --isolated qa-session
npm run flarebase -- dev --open
```

Use `--isolated` when you need a clean local state directory without disturbing your default dev state.

Use `flarebase dev` as the standard local entrypoint. It reads `flarebase.config.ts` and injects the managed bindings required for local development, including single-instance D1 namespaces.

Config evaluation and the local Worker receive the same values from
`.env.development`/`.dev.vars`. Shell-only `NODE_ENV` and
`*_RATE_LIMIT_PROFILE` values are also propagated. To expose another
shell-only value to `flarebase.config.ts` and the local Worker, list its exact
name in `FLAREBASE_CONFIG_ENV_ALLOWLIST` (comma-separated). `flarebase dev`
materializes the resulting values in an ignored, mode-`0600` `.dev.vars`
inside `.flarebase/targets/dev-app`, replaces that file whenever config or env
inputs reload, and prevents Wrangler from copying unrelated parent-shell
variables. The generated dev Wrangler config populates `process.env` from
those isolated Worker bindings, so config modules and request handlers see the
same values. This dev-only secret file is not part of `build-app` or `pack`
artifacts; do not enable `CLOUDFLARE_INCLUDE_PROCESS_ENV` as a workaround.

The starter project does not create a default `posts` table anymore. Define your first DB block in `flarebase.config.ts`, or use the dev dashboard to create a database block, table, or storage bucket and let it write back to config for you.

Raw `wrangler dev` is an advanced/manual path. Use it only when you are intentionally supplying a complete Wrangler config yourself, such as an explicit `--config` test setup.

## 2. Generate Types And Migration Snippets

Generate TypeScript types from the current schema:

```bash
npm run flarebase -- typegen
npm run flarebase -- typegen --output src/flarebase.d.ts
```

Generate a migration snippet:

```bash
npm run flarebase -- migration create add-post-slug
npm run flarebase -- migration create add-post-slug --table posts
```

Use `migration create` when you need a scaffolded SQL snippet to paste back into `flarebase.config.ts`. Use the `--table` form when you want the CLI to infer the next migration version for a specific table.

## 3. Deploy To Cloudflare

Prepare production secrets:

```bash
cp .env.release.example .env.release
```

Deploy:

```bash
npm run flarebase -- deploy
```

Preview only:

```bash
npm run flarebase -- deploy --dry-run
```

CI-oriented destructive schema behavior:

```bash
npm run flarebase -- deploy --if-destructive reject
npm run flarebase -- deploy --if-destructive reset
```

Automation-oriented form:

```bash
flarebase --json --non-interactive deploy
```

If deployment needs a destructive-change confirmation, the CLI returns `needs_input` instead of waiting on a prompt. If Cloudflare auth must be completed in a browser, it returns `needs_user_action` with instructions your agent can hand to the user.

What `deploy` manages for you:

- validates `flarebase.config.ts`
- bundles functions and runtime scaffolding
- attaches `.env.release` and CLI-managed secrets to the same Worker version as
  the code/config upload (a mode-0600 temporary file is removed immediately)
- checks the remote Worker before changing service/JWT secrets. If an existing
  Worker has a CLI-managed secret but the private `.flarebase/secrets.json`
  authority is missing, weak, duplicated, symlinked, malformed, or oversized,
  deploy stops before publish instead of inventing a mismatched local value.
  Restore that mode-0600 file from a private deployment backup or use an
  explicit key rotation/recovery flow; a fresh public checkout alone is not
  credential authority.
- provisions or reuses managed Cloudflare resources such as KV, D1, R2, Vectorize, Hyperdrive, and Turnstile when the project configuration requires them; managed CAPTCHA hostname changes are serialized by an expiring remote D1 lease and use a same-widget `old∪new` stage, version-owned Worker publish, and exact finalization
- runs `scripts/flarebase-post-scaffold.mjs`, when present, as a non-interactive project hook with a five-minute hard timeout
- writes a deploy manifest under `.flarebase/` so later cleanup can target the same project resources

Before you treat the release as healthy, verify more than a public route:

- hit one public App Function such as `GET /api/functions/ping`
- hit one service-key-backed admin path that exercises managed resources, such as `admin.sql('shared', undefined, 'SELECT 1')` or `admin.auth.listUsers()`

The deploy manifest at `.flarebase/cloudflare-deploy-manifest.json` is also what later `destroy` and cleanup flows use to identify the project's managed Cloudflare resources.

## 4. Inspect And Tear Down A Deployment

Stream logs from the deployed Worker:

```bash
npm run flarebase -- logs
npm run flarebase -- logs --format json
npm run flarebase -- logs --filter status:500
npm run flarebase -- logs --name my-worker
```

Preview a cleanup:

```bash
npm run flarebase -- destroy --dry-run
```

Execute the cleanup:

```bash
npm run flarebase -- destroy --yes
```

If the project manages an R2 `STORAGE` bucket, `destroy` can also wipe the bucket before deletion when it has a reachable Worker URL and Service Key:

```bash
npm run flarebase -- destroy --yes --url https://my-worker.workers.dev --service-key <service-key>
```

The deploy manifest URL is authoritative. If the manifest has no proven
`workers.dev` URL or you intentionally use another exact HTTPS origin, add
`--allow-worker-url-override` only after independently verifying the target.
`destroy` does not inherit `FLAREBASE_URL`, which could point at another project.

By default, `destroy` deletes only resources whose managed ownership is recorded
in the current v2 deploy manifest. Missing or damaged manifests fail closed,
and v1 ownership remains untrusted. Legacy recovery inferred from
`wrangler.toml` requires `--allow-untracked-resources` and an exact 32-hex
account proof; the real delete then compares that proof with the authenticated
Cloudflare account.

## 5. Move Or Repair Data

Seed local or remote data:

```bash
npm run flarebase -- seed
npm run flarebase -- seed --file flarebase.seed.json
npm run flarebase -- seed --namespace shared
npm run flarebase -- seed --namespace workspace --id demo-tenant
npm run flarebase -- seed --reset
```

`Ctrl+C` is treated as an immediate cancellation for long-running flows such as `seed` and `backup`. Automation should interpret exit code `130` as a user abort rather than as a malformed JSON response.

Use `--namespace` and `--id` for dynamic DB blocks. For single-instance blocks, the CLI can usually infer the namespace automatically.

Export a table:

```bash
npm run flarebase -- export --table posts --url https://my-worker.workers.dev --service-key <service-key>
npm run flarebase -- export --table posts --output artifacts/posts.json
```

Create and restore portable backups:

```bash
npm run flarebase -- backup create --url https://my-worker.workers.dev --service-key <service-key>
npm run flarebase -- backup create --include-secrets --include-storage
npm run flarebase -- backup restore --from ./backup/backup.json --url https://my-worker.workers.dev --service-key <service-key> --yes
```

Config snapshots are structural: namespaces, tables, schemas, and feature
settings remain available for discovery, while embedded OAuth/email/SMS/DB and
plugin credentials are always redacted. `--include-secrets` adds only the
separate explicit secrets payload.

Automation-oriented restore:

```bash
flarebase --json --non-interactive backup restore --from ./backup/backup.json --url https://my-worker.workers.dev --service-key <service-key> --yes
```

In non-interactive mode, omit `--yes` only if your caller is prepared to handle a `needs_input` response and retry explicitly.

Use provider migration when auth or data namespaces move between D1 and PostgreSQL/Neon:

```bash
npm run flarebase -- migrate
npm run flarebase -- migrate --scope auth
npm run flarebase -- migrate --scope data
npm run flarebase -- migrate --namespace shared
npm run flarebase -- migrate --dry-run --url https://my-worker.workers.dev --service-key <service-key>
```

`migrate` auto-detects provider changes from the saved schema snapshot when possible. If config evaluation is unavailable, pass `--scope` or `--namespace` explicitly.

If you want FlareBase to create or reconnect a Neon project for a PostgreSQL block, you can also use the optional helper:

```bash
npm run flarebase -- neon setup --namespace shared
```

The core runtime model is still `provider: 'postgres'` plus a connection-string env key in `flarebase.config.ts`. `flarebase neon setup` and the dev dashboard's Neon actions just fill those env values for you.

## 6. Manage Secrets, Keys, And Admin Access

Workers Secrets:

```bash
npm run flarebase -- secret set STRIPE_SECRET_KEY
npm run flarebase -- secret set STRIPE_SECRET_KEY --value sk_live_...
npm run flarebase -- secret list
npm run flarebase -- secret delete STRIPE_SECRET_KEY
```

Service Key and JWT rotation:

```bash
npm run flarebase -- keys list
npm run flarebase -- keys rotate
npm run flarebase -- keys rotate-jwt
```

`keys rotate-jwt` writes the previous JWT secrets back as `*_OLD` values so refresh-token grace periods can continue to work after rotation. Redeploy after rotating JWT secrets.

Bootstrap the first admin account for a deployed project:

```bash
npm run flarebase -- admin bootstrap --url https://my-worker.workers.dev --service-key <service-key> --email admin@example.com
```

Reset an admin password:

```bash
npm run flarebase -- admin reset-password --local --email admin@example.com
npm run flarebase -- admin reset-password --local --email admin@example.com --password new-password-123
npm run flarebase -- admin reset-password --url https://my-worker.workers.dev --service-key <service-key>
npm run flarebase -- admin reset-password --email admin@example.com --password new-password-123 --url https://my-worker.workers.dev --service-key <service-key>
```

Use the `--local` form while `flarebase dev` is running and you need to recover the admin account in your local D1 state.

The non-interactive form is the one you want for CI, recovery playbooks, and scripted operations.

## 7. Work With Plugins And Webhooks

Inspect configured plugins:

```bash
npm run flarebase -- plugins list
```

Scaffold a new plugin:

```bash
npm run flarebase -- create-plugin my-plugin
npm run flarebase -- create-plugin my-plugin --with-client js
npm run flarebase -- create-plugin my-plugin --with-client all
```

Clean up a removed plugin's namespaced data:

```bash
npm run flarebase -- plugins cleanup @myorg/plugin-prefix --url https://my-worker.workers.dev --service-key <service-key> -y
```

If the plugin may have touched dynamic Durable Object-backed namespaces on Cloudflare, also pass account credentials:

```bash
npm run flarebase -- plugins cleanup @myorg/plugin-prefix \
  --url https://my-worker.workers.dev \
  --service-key <service-key> \
  --account-id <cloudflare-account-id> \
  --api-token <cloudflare-api-token> \
  -y
```

Simulate incoming webhook events during development:

```bash
npm run flarebase -- webhook-test stripe
npm run flarebase -- webhook-test stripe --event checkout.session.completed
npm run flarebase -- webhook-test stripe --all
```

## 8. Self-Hosting, Shells, And DX

Build and run the Docker image:

```bash
npm run flarebase -- docker build
npm run flarebase -- docker run
npm run flarebase -- docker run --port 3000 --detach
npm run flarebase -- docker run --bootstrap-admin-email admin@example.com
```

Set up shell completion:

```bash
flarebase completion bash >> ~/.bashrc
flarebase completion zsh >> ~/.zshrc
flarebase completion fish > ~/.config/fish/completions/flarebase.fish
```

Check or change telemetry preferences:

```bash
npm run flarebase -- telemetry status
npm run flarebase -- telemetry enable
npm run flarebase -- telemetry disable
```

Upgrade project packages:

```bash
npm run flarebase -- upgrade --check
npm run flarebase -- upgrade
npm run flarebase -- upgrade --target 0.2.0 --force
```
