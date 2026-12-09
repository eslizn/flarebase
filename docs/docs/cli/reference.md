---
sidebar_position: 2
---

# CLI Reference

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

This page lists the FlareBase CLI surface by command family. For task-oriented walkthroughs, start with [CLI Workflows](/docs/cli/workflows).

## Global Flags

| Flag | Meaning |
| --- | --- |
| `--verbose` | Print more detail while the command runs |
| `--quiet` | Suppress non-essential output |
| `--json` | Emit machine-readable JSON when the command supports it |
| `--non-interactive` | Disable prompts and return structured `needs_input` or `needs_user_action` results |

## Agent-Friendly Mode

Use `--json --non-interactive` when another tool or agent is orchestrating the CLI.

- `needs_input` means the CLI needs an explicit flag value instead of opening a prompt
- `needs_user_action` means a human step is required, such as a browser-based Cloudflare login
- `error` means the command cannot continue and includes a stable `code` plus optional `hint` and `details`
- successful commands continue to return their normal JSON payloads with `status: "success"`

The structured payloads follow a consistent shape:

| Status | Meaning | Common fields |
| --- | --- | --- |
| `success` | Command completed | `status` plus command-specific output fields |
| `needs_input` | A missing explicit choice blocked progress | `code`, `message`, `field`, `choices` |
| `needs_user_action` | A human must do something outside the CLI | `code`, `message`, `action` |
| `error` | The command failed without further interaction | `code`, `message`, `hint`, `details` |

To introspect the live command surface, use:

```bash
flarebase --json describe
flarebase --json describe --command "deploy"
flarebase --json describe --command destroy
```

Long-running commands still treat `Ctrl+C` as an immediate cancellation. If a user interrupts the process, the CLI may exit with code `130` instead of emitting a final JSON payload.

## Aliases

| Command | Alias |
| --- | --- |
| `dev` | `dv` |
| `deploy` | `dp` |
| `logs` | `l` |
| `upgrade` | `up` |
| `migration` | `mg` |
| `typegen` | `tg` |

## Common Environment Variables

| Variable | Used by |
| --- | --- |
| `FLAREBASE_URL` | Remote commands such as `admin` and `seed` |
| `FLAREBASE_SERVICE_KEY` | Remote admin commands that authenticate with the root Service Key |
| `CLOUDFLARE_API_TOKEN` | Non-interactive Cloudflare deploy/destroy and operations that touch account-level resources |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare operations that need account scoping |

## Project Lifecycle

### `init`

Install FlareBase from Git and initialize the project as shown in the [Quickstart](/docs/getting-started/quickstart). Once the project has npm scripts, use `npm run flarebase -- init [dir] [--no-dev]` to initialize another project with the same dependency.

### `dev`

```bash
npm run flarebase -- dev --env-file .env.local
npm run flarebase -- dev --env-file .env.local --port 8787
npm run flarebase -- dev --env-file .env.local --host 0.0.0.0
npm run flarebase -- dev --env-file .env.local --isolated
npm run flarebase -- dev --isolated qa-session --reset-local-db
npm run flarebase -- dev --env-file .env.local --open
```

Boot the local runtime with config and function hot reload. The default local surface includes the REST API plus the database subscription WebSocket endpoint at `/api/db/subscribe`.

`dev --reset-local-db` moves the selected slot's primary D1 directory aside
and exits without starting a Worker. It includes local users, administrators,
and application records, but leaves KV, R2 and Durable Objects alone. Use the
same `--isolated` slot and port as for normal development; `--auto-port` is not
supported for a reset. FlareBase refuses to reset state it cannot verify or a
slot held by a running dev process. See the [local reset and recovery steps](/docs/cli/workflows#1-scaffold-and-run-locally).

If `flarebase.config.ts` defines `frontend.directory`, `dev` also serves that prebuilt bundle from the same local origin. Build the frontend before starting the runtime.

`dev` now runs from a self-contained bundle staged under `.flarebase/targets/dev-app`, so local execution no longer depends on Wrangler importing your source tree directly at runtime.

`dev` and the server package's `dev:raw` script are development-only. Use `deploy` for production.

If a generated config shim contains injected development values, the CLI
writes it with owner-only (`0600`) permissions on supported platforms. Shims
without embedded values remain ordinary generated source.

### `deploy`

```bash
npm run flarebase -- deploy
npm run flarebase -- deploy --dry-run
npm run flarebase -- deploy --bootstrap-admin-url https://api.example.com
npm run flarebase -- deploy --if-destructive reject
```

Validate config, upload explicitly selected application secrets, provision managed Cloudflare resources, and deploy the Worker.

`--bootstrap-admin-url` selects a Cloudflare Custom Domain for post-deploy checks and administrator initialization. The CLI verifies that the domain is enabled on the deployed production Worker before using it.

`deploy` also writes `.flarebase/cloudflare-deploy-manifest.json`, which later destroy and cleanup flows use to target the same project-scoped Cloudflare resources.

On first deployment the CLI reserves a new Worker through Cloudflare before
uploading code and records its immutable ID in
`.flarebase/cloudflare-worker.pending.json`. Keep this and the other pending
ownership files if deployment fails. A retry after upload verifies the same
Worker ID and previously recorded storage identities, then publishes on that
Worker without opening a new database or rotating its managed secrets. A
same-name Worker is never evidence of ownership; a lost reservation response
can only be recovered by matching the reservation tag stored before creation.

On first deployment, the CLI creates the primary D1 for the selected Worker and
Cloudflare account. Leave the generated `DB` binding at `database_id = "local"`
in your source config. An existing D1, even if empty, cannot be adopted by name
or ID. A different Worker or account requires a separate project and deploy
state; older deployments are not upgraded in place.

The CLI writes `.flarebase/cloudflare-primary-d1.pending.json` before it starts
creation and records the returned ID before provisioning other resources. Keep
this file on a failed deployment. A retry can reuse the D1 only when it verifies
the recorded account, Worker, ID, and database name. If creation succeeded but
its result could not be recorded, the CLI stops for manual investigation rather
than adopting a similarly named database. A pending D1 record never proves
Worker ownership on its own.

The CLI manages the internal `KV` binding and any `config.kv` binding without
an explicit remote ID. It saves creation intent and returned IDs in per-binding
`.flarebase/cloudflare-kv-*.pending.json` records. Keep these on failed deploys.
To bind a pre-provisioned KV, give its non-reserved binding a real namespace ID
in a root `[[kv_namespaces]]` block of `wrangler.toml`. The CLI verifies the ID in
the selected account but never includes the external namespace in its managed
deletion set. An explicit remote ID for the internal `KV` binding is rejected.

For Vectorize, a root Wrangler `[[vectorize]]` binding with an explicit
`index_name` is external: deploy verifies that the index exists in the selected
account and binds it without provisioning or deleting it. For other
`config.vectorize` entries, the CLI creates a managed index and saves its
creation time and ownership tag under `.flarebase/cloudflare-vectorize-*.pending.json`.
Keep these records on a failed deployment. An index replaced under the same
name does not match the old deployment's record.

R2 buckets in root `[[r2_buckets]]` blocks are CLI-managed. Deploy records
their account, binding, jurisdiction and exact Cloudflare creation time.
Keep `.flarebase/cloudflare-r2-*.pending.json` after a failed deployment.
A bucket with the same name but a different creation time is not the same
resource, nor is a bucket in a different jurisdiction.

For managed CAPTCHA (`captcha: true`), Turnstile is recorded by site key,
creation time and the immutable Worker ID. Keep
`.flarebase/cloudflare-turnstile.pending.json` after a failed deploy. If creation
was not confirmed, inspect the account before retrying; an existing widget is
never taken over by name or inferred from the live Worker. The existing
hostname transition still stages old and new domains under the D1 lease, then
narrows the list only once the new Worker version serves 100% of traffic.
Manual CAPTCHA credentials remain external and are never deleted by FlareBase.

Keep the completed manifest with the deployment. If it is missing or invalid,
restore the recorded deployment state rather than using an old manifest or
attempting to infer ownership from `wrangler.toml`.

There is no default env file. To upload values from the CLI process rather than a file, explicitly name the keys in `FLAREBASE_RUNTIME_ENV_ALLOWLIST` (comma-separated). Deploy/control credentials cannot be uploaded this way. Values from `deploy --env-file <path>` are applied through Wrangler's temporary,
version-bound secrets file. Deploy and deploy dry-run do not copy those
plaintext values into `generated-config.ts` or the application bundle.

Hosted runtime authority and local/test switches are not valid Worker secrets.
Deploy rejects protected names such as `FLAREBASE_CONFIG`, `FLAREBASE_TEST`,
`FLAREBASE_TEST_BUILD`, `FLAREBASE_LOCAL_DEV_BUILD`, `FLAREBASE_USE_TEST_CONFIG`, `VITEST*`, `NODE_ENV`,
`FLAREBASE_RUNTIME_MODE`, `FLAREBASE_DEV_SIDECAR_PORT`,
`FLAREBASE_INTERNAL_WORKER_URL`, `FLAREBASE_EMAIL_API_URL`, `FLAREBASE_SMS_API_URL`, and
`FLAREBASE_APP_WEB_*_URL` through `--env-file` or source Wrangler `[vars]`
(`FLAREBASE_RUNTIME_MODE` itself is normalized as a CLI-owned public var). It also inspects an existing
Worker's secret-name list before provisioning and publishing. If a legacy
protected secret exists, verify the Worker, inspect `npm run flarebase -- secret list`,
then remove only the named entry explicitly with `npm run flarebase -- secret delete
<name>`; deploy never deletes a live secret implicitly.

Deploy and dry-run also reject active ambient test/config
selectors in the CLI process (`FLAREBASE_CONFIG`, `FLAREBASE_TEST`, `FLAREBASE_TEST_BUILD`,
`FLAREBASE_LOCAL_DEV_BUILD`, `FLAREBASE_DEV_SIDECAR_PORT`, `FLAREBASE_INTERNAL_WORKER_URL`, mock email/SMS URLs,
`FLAREBASE_USE_TEST_CONFIG`, `VITEST*`, `NODE_ENV=test`, or a non-Cloudflare
`FLAREBASE_RUNTIME_MODE`). `NODE_ENV=production` is allowed. This prevents the
config evaluator from building a production bundle under test authority.

`FLAREBASE_TEST_BUILD` and `FLAREBASE_LOCAL_DEV_BUILD` are additionally forbidden
in source Wrangler `vars`/`define` declarations, including environment,
quoted, dotted, and inline-table forms. Build-app, deploy dry-run, and
live deploy all apply the same check. Only FlareBase's dedicated test config may
compile the test selector; only `flarebase dev` may inject the local selector.
The trusted local build permits its loopback sidecar port only when the
CLI-owned runtime mode is `local-development`. A runtime var, secret, env file,
or ambient shell value with either selector name never grants authority.

Deployment/control credentials are not application secrets. The selected application env file
and existing Worker-secret preflight reject Cloudflare account/API tokens,
npm and GitHub tokens. Supply them only to the CLI process. The sole
exception is the explicit runtime Cloudflare API opt-in, which maps the selected
scoped token to `CF_API_TOKEN`/`CF_ACCOUNT_ID` so the Worker can query
Analytics Engine; the original credential name is never uploaded. The Worker
cannot delete itself or its resources; use `flarebase destroy` from the CLI.

When `email.provider` is `cloudflare`, deploy validates `email.binding` as a
Worker-safe JavaScript identifier (default `EMAIL`) and adds the required
`[[send_email]]` binding to its generated Wrangler configuration. An existing
matching binding and its destination restrictions are preserved.

The generated hosted Wrangler config also owns
`nodejs_compat_populate_process_env` (deduplicated with existing compatibility
flags), so version-bound Worker secrets remain available through `process.env`
even with compatibility dates before Cloudflare's newer default behavior.

For a release deployment, Wrangler must report the concrete, name-bound
`workers.dev` URL before FlareBase can bootstrap the admin account and verify
the deployed admin surface. The URL must be an HTTPS origin whose first
hostname label exactly matches the configured Worker name; custom domains,
other Worker names, and URL paths/queries are not accepted as publish proof.
If the Worker publish succeeds but Wrangler does
not report that URL, the CLI preserves the local deploy manifest with no
unverified URL authority and exits with a partial-deploy error. Verify the
published Worker URL, complete `npm run flarebase -- admin bootstrap --url
<worker-url>`, and rerun deploy instead of treating that run as release-ready.

Before invoking Wrangler, `deploy` now builds a fresh app bundle under `.flarebase/targets/deploy-app` and deploys that self-contained runtime instead of reading the source project tree directly.

If `frontend.directory` is configured, `deploy` packages that prebuilt static bundle into the Worker assets upload. Reserved routes such as `/api/*`, `/admin/*`, and `/openapi.json` still win before the frontend bundle.

Both deployment and dry run reject destructive schema changes not covered by an
explicit migration. `--if-destructive reject` is the only supported policy and
is already the default. The structured issue is
`destructive_schema_migration_required`; no reset or confirmation is offered.
In `--json --non-interactive` mode, Cloudflare auth can return
`needs_user_action` with browser-login instructions.

After deploy, verify both a public function route and a service-key-backed admin path before treating the release as healthy.

### `destroy`

```bash
npm run flarebase -- destroy --dry-run
npm run flarebase -- destroy --yes
npm run flarebase -- destroy --dry-run --purge-storage
```

A completed Lean Core manifest is mandatory. The CLI verifies the Worker name
and immutable ID in the recorded account before deleting any resource; it then
deletes the Worker by ID without forcing deletion through external references.
Neither legacy records
nor Wrangler configuration can authorize deletion, even if the names match.
Restore the completed manifest if it is missing or damaged.

By default, `destroy` leaves non-empty R2 buckets untouched and stops before
removing other resource types. To erase objects, stop writes and explicitly
pass `--purge-storage`. Cleanup uses the recorded Cloudflare bucket directly,
not a Worker URL or Service Key. If a background emptying job is still
running, wait for it to finish before retrying. Any configured event
notification rules or active multipart uploads must be removed before
Cloudflare can delete the bucket.


| Flag | Description |
| --- | --- |
| `--dry-run` | Validate identity and print the plan without remote deletion |
| `--purge-storage` | Erase objects from verified R2 buckets before deleting them |
| `--yes` | Confirm the validated deletion plan non-interactively |

### `logs`

```bash
npm run flarebase -- logs
npm run flarebase -- logs --format json
npm run flarebase -- logs --filter status:error
npm run flarebase -- logs --name my-worker
```

Stream logs from the deployed Worker.

| Flag | Description |
| --- | --- |
| `--format <format>` | Output format (`json` or default pretty-print) |
| `--filter <filter>` | Invocation status (`ok`, `error`, or `canceled`; not an HTTP code), method, or log text |
| `--name <name>` | Worker name, auto-detected from wrangler.toml |

### `upgrade`

For `@eslizn/flarebase` from GitHub Packages, change the version or dist-tag in `package.json` (`canary`, `latest`, or a semver) and run `npm install`.

The `upgrade` command only rewrites an existing `git+` dependency to a release tag:

~~~bash
npm run flarebase -- upgrade v1.0.0 --check
npm run flarebase -- upgrade v1.0.0
~~~

Use `--check` to print the selected tag without installing. The tag must look like `v1.0.0`. This command does not apply to registry versions.

### `migration`

```bash
npm run flarebase -- migration create add-post-slug
npm run flarebase -- migration create add-post-slug --table posts
```

Generate migration snippets to paste back into `flarebase.config.ts`.

### `seed`

```bash
npm run flarebase -- seed
npm run flarebase -- seed --file flarebase.seed.json
npm run flarebase -- seed --reset
```

Load fixture data into configured business tables in the target project. Use `--url` for an explicit server.

With `--reset`, each table deletes at most 100 visible records atomically before inserting fixtures. If a table exceeds the limit or the reset is rejected, seeding stops; earlier tables may already have changed.

See [Deployment data recovery](/docs/guides/backup-restore) for operator responsibilities.

### `typegen`

```bash
npm run flarebase -- typegen
npm run flarebase -- typegen --output src/flarebase.d.ts
```

Generate TypeScript types from the current schema.

`typegen` fully evaluates `flarebase.config.ts`. Invalid or legacy config syntax fails fast instead of silently falling back to partial regex parsing.

## Security And Admin

### `secret`

```bash
npm run flarebase -- secret set STRIPE_SECRET_KEY
npm run flarebase -- secret set STRIPE_SECRET_KEY --value sk_live_...
npm run flarebase -- secret list
npm run flarebase -- secret delete STRIPE_SECRET_KEY
```

Manage Cloudflare Workers secrets used by the project.

`secret set` refuses hosted runtime authority, test-selector, and mock/action
URL names reserved by FlareBase, as well as deploy/control credential names.
`secret delete` remains available so legacy copies can be removed deliberately.

| Subcommand | Flag | Description |
| --- | --- | --- |
| `set` | `--value <value>` | Secret value, skip interactive prompt |

### `keys`

```bash
npm run flarebase -- keys list
npm run flarebase -- keys rotate
npm run flarebase -- keys rotate-jwt
```

Inspect and rotate the root Service Key and JWT signing secrets.

### `admin`

```bash
npm run flarebase -- admin bootstrap --url https://my-worker.workers.dev --service-key <service-key> --email admin@example.com
npm run flarebase -- admin bootstrap --url http://localhost:8787 --service-key <service-key> --email admin@example.com
npm run flarebase -- admin reset-password --local --email admin@example.com
npm run flarebase -- admin reset-password --local --email admin@example.com --password new-password-123
npm run flarebase -- admin reset-password --url https://my-worker.workers.dev --service-key <service-key>
npm run flarebase -- admin reset-password --email admin@example.com --password new-password-123 --url https://my-worker.workers.dev --service-key <service-key>
```

Bootstrap the first admin account, then recover or rotate admin access credentials.

### `settings`

```bash
npm run flarebase -- settings get auth --url https://my-worker.workers.dev --service-key <service-key>
npm run flarebase -- settings set auth --set phoneAuth=true --set miniPrograms.wechat.enabled=true --set miniPrograms.wechat.appId=wx123 --set miniPrograms.wechat.appSecret=secret
npm run flarebase -- settings set email-templates --file ./email-override.json
npm run flarebase -- settings set integrations --data '{"captcha":{"enabled":true,"siteKey":"0x...","secretKey":"0x..."}}'
npm run flarebase -- settings reset auth
npm run flarebase -- settings reset integrations --integration push
```

Read, update, and reset Layer A runtime settings stored encrypted in D1 (`_runtime_settings`).

- Valid `<section>` values: `auth`, `email-templates`, `integrations`
- Updates (`set`) accept `--data <json>`, `--file <path>`, and repeatable `--set <dot.path=value>` assignments
- Secrets sent via `settings set` are AES-GCM encrypted at rest and never returned in `settings get` output (masked with `has*` booleans)
- Use `settings reset <section>` (with optional `--integration <email|push|sms|captcha>` for `integrations`) to clear D1 runtime overrides back to `flarebase.config.ts` / environment defaults

## Plugins And Tooling

### `describe`

```bash
npm run flarebase -- --json describe
npm run flarebase -- --json describe --command destroy
```

Emit a machine-readable description of the CLI command tree, including aliases, arguments, options, and subcommands.

### `plugins`

```bash
npm run flarebase -- plugins list
```

Inspect configured plugins. Removing a plugin does not delete its stored data.

### `create-plugin`

```bash
npm run flarebase -- create-plugin my-plugin
npm run flarebase -- create-plugin my-plugin --with-client js
npm run flarebase -- create-plugin my-plugin --with-client all
```

Scaffold a plugin package with server and optional client SDK boilerplate.

## Static Frontend Config

```ts title="flarebase.config.ts"
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  frontend: {
    directory: './web/dist',
    mountPath: '/',
    spaFallback: true,
    headers: {
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  },
});
```

Use `frontend` when you want FlareBase to serve a prebuilt static app.

Build the frontend first. Commands such as `dev` and `deploy` then use this config when serving or bundling it.

| Field | Meaning |
| --- | --- |
| `directory` | Required build output directory to serve |
| `mountPath` | Optional URL prefix for the bundle, default `/` |
| `spaFallback` | Optional SPA navigation fallback to `index.html` for HTML requests |
| `headers` | Optional string response headers for successfully served frontend assets |

FlareBase does not run your frontend build command. Build the bundle first, then run the development or deploy command.

### `webhook-test`

```bash
npm run flarebase -- webhook-test stripe
npm run flarebase -- webhook-test stripe --all
npm run flarebase -- webhook-test stripe --event checkout.session.completed
```

Replay synthetic webhook payloads to local handlers.

### `telemetry`

```bash
npm run flarebase -- telemetry status
npm run flarebase -- telemetry disable
npm run flarebase -- telemetry enable
```

Inspect or change CLI telemetry preferences.
