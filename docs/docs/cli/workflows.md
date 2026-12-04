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
cp .env.example .env.local
npm run dev -- --env-file .env.local
~~~

By default, local dev runs the API on `http://localhost:8787`. The Admin Dashboard is available at `http://localhost:8787/admin`, and `--open` will open it in your browser automatically.

Common `dev` patterns:

```bash
npm run flarebase -- dev --env-file .env.local --port 8787
npm run flarebase -- dev --env-file .env.local --host 0.0.0.0
npm run flarebase -- dev --env-file .env.local --isolated
npm run flarebase -- dev --env-file .env.local --isolated qa-session
npm run flarebase -- dev --env-file .env.local --open
```

Use `--isolated` when you need a clean local state directory without disturbing your default dev state.

To reset an existing **local** primary database, stop its dev process and use
the same slot options you normally use to start it:

```bash
npm run flarebase -- dev --isolated qa-session --reset-local-db
```

The command prints the state and recovery paths and exits. It moves only
`v3/d1` into an archive: local users, administrators, and application data will
start fresh, but the slot's other bindings are unchanged. To recover, stop dev,
move any newly created `v3/d1` aside, and move the reported recovery directory
back to `v3/d1` under the reported state directory. Keep the slot's ownership
marker intact. If a crash left a stale `.flarebase-primary-d1-dev.lock`, verify
that no dev process is using the slot before removing that lock file.

Use `flarebase dev` as the standard local entrypoint. It reads `flarebase.config.ts` and injects the managed bindings required for local development, including single-instance D1 namespaces.

Config evaluation and the local Worker receive the same values from
the selected `--env-file` or the process environment. The CLI does not discover
project env files. The explicit file takes precedence and receives missing JWT
keys; without a file, provide both JWT keys through the process. Shell-only `NODE_ENV` and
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

The starter project does not create a default `posts` table anymore. Define your first table under `database.tables` in `flarebase.config.ts`, or use the dev dashboard to create a table or storage bucket and let it write back to config for you.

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
cp .env.example .env.worker
```

Deploy:

```bash
npm run flarebase -- deploy --env-file .env.worker
```

Preview only:

```bash
npm run flarebase -- deploy --env-file .env.worker --dry-run
```

Destructive changes without an explicit migration are rejected for deployments and dry runs. CI can specify the default policy explicitly:

```bash
npm run flarebase -- deploy --if-destructive reject
```

Automation-oriented form:

```bash
flarebase --json --non-interactive deploy
```

For an uncovered destructive change the CLI returns
`destructive_schema_migration_required` without prompting or resetting a
database. If Cloudflare auth must be completed in a browser, it returns
`needs_user_action` with instructions your agent can hand to the user.

What `deploy` manages for you:

- validates `flarebase.config.ts`
- bundles functions and runtime scaffolding
- attaches explicitly supplied and CLI-managed secrets to the same Worker version as
  the code/config upload (a mode-0600 temporary file is removed immediately)
- checks the remote Worker before changing service/JWT secrets. If an existing
  Worker has a CLI-managed secret but the private `.flarebase/secrets.json`
  authority is missing, weak, duplicated, symlinked, malformed, or oversized,
  deploy stops before publish instead of inventing a mismatched local value.
  Restore that mode-0600 file from a private deployment backup or use an
  explicit key rotation/recovery flow; a fresh public checkout alone is not
  credential authority.
- creates or reuses the Worker, primary D1, and any managed KV, R2, Vectorize
  and Turnstile resources using recorded identities, never same-name adoption.
  Managed CAPTCHA hostname changes are serialized by a remote D1 lease and use
  a same-widget `old∪new` stage, version-owned publish, and exact finalization
- runs `scripts/flarebase-post-scaffold.mjs`, when present, as a non-interactive project hook with a five-minute hard timeout
- writes a deploy manifest under `.flarebase/` so later cleanup can target the same project resources

Before you treat the release as healthy, verify more than a public route:

- hit one public App Function such as `GET /api/functions/ping`
- hit one service-key-backed admin path that exercises managed resources, such as `admin.auth.listUsers()`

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

For a non-empty managed R2 bucket, stop application writes and explicitly
enable object cleanup:

```bash
npm run flarebase -- destroy --dry-run --purge-storage
npm run flarebase -- destroy --yes --purge-storage
```

Cleanup targets the verified R2 bucket in its Cloudflare account and
jurisdiction, not the Worker's `STORAGE` binding. If Cloudflare starts a
background job, wait for it before retrying. Without the flag, destroy stops
on non-empty buckets without erasing their objects.

The completed deploy manifest is required for the Worker and managed resources.
Wrangler names and bindings are never used to infer deletion authority.

## 5. Seed Test Data

Seed local or remote data:

```bash
npm run flarebase -- seed
npm run flarebase -- seed --file flarebase.seed.json
npm run flarebase -- seed --reset
```

`Ctrl+C` is treated as an immediate cancellation for long-running flows such as `seed`. Automation should interpret exit code `130` as a user abort rather than as a malformed JSON response.

The target always uses the primary database. Namespace and instance selectors are not supported.

With `--reset`, each table deletes at most 100 visible records atomically before inserting fixtures. If a table exceeds the limit or the reset is rejected, seeding stops; earlier tables may already have changed.

See [Deployment data recovery](/docs/guides/backup-restore) for operator responsibilities.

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

Removing a plugin does not delete its stored data. Operators decide whether to retain or remove it.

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
cp .env.example .env.container
npm run flarebase -- docker run --env-file .env.container
npm run flarebase -- docker run --env-file .env.container --port 3000 --detach
npm run flarebase -- docker run --env-file .env.container --bootstrap-admin-email admin@example.com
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
