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
| `FLAREBASE_PROXY_MODE` | Docker/pack forwarding mode, `cidr` by default or `fly` for Fly Proxy HTTP ingress |
| `FLAREBASE_TRUSTED_PROXY_CIDRS` | Comma-separated trusted proxy hop addresses or CIDRs in `cidr` mode |
| `LOCAL_PROTOCOL`, `HTTPS_CERT_PATH`, `HTTPS_KEY_PATH` | Explicit TLS termination at the generated Docker/pack gateway |
| `FLAREBASE_GATEWAY_MAX_CONNECTIONS` | Docker/pack public-gateway connection cap; default `512`, range 1–65,535 |
| `FLAREBASE_GATEWAY_MAX_REQUEST_BODY_BYTES` | Streaming request cap; default and maximum `5368709120` (5 GiB) |
| `FLAREBASE_GATEWAY_HEADERS_TIMEOUT_MS` | Complete-header deadline; default `15000`, maximum `300000` |
| `FLAREBASE_GATEWAY_REQUEST_TIMEOUT_MS` | Complete-request deadline; default `900000`, maximum `86400000` |
| `FLAREBASE_GATEWAY_IDLE_TIMEOUT_MS` | Ordinary inbound socket idle timeout; default `30000`, maximum `3600000` |
| `FLAREBASE_GATEWAY_KEEP_ALIVE_TIMEOUT_MS` | Idle keep-alive timeout; default `5000`, maximum `300000` |
| `FLAREBASE_GATEWAY_UPSTREAM_TIMEOUT_MS` | Loopback-upstream idle timeout; default `300000`, maximum `3600000` |
| `FLAREBASE_GATEWAY_EVENT_COALESCE_WINDOW_MS` | Metadata-only failure-event collection window; default `5000`, maximum `60000` |
| `FLAREBASE_GATEWAY_MIN_FREE_BYTES` | Persistence reserve; default `536870912` (512 MiB), nonnegative safe integer |
| `FLAREBASE_GATEWAY_RECOVERY_FREE_BYTES` | Reopen watermark; default is the reserve plus `134217728` (128 MiB) and must be greater than the reserve |

All gateway values are positive integers. Invalid values fail launcher startup
before external admission. Established WebSockets clear HTTP idle/upstream
timers. Gateway operational events are coalesced by finite controlled event
class and omit request URLs, queries, headers, bodies, credentials, and client
identity.

The Docker/pack gateway shares one cached filesystem sample across HTTP,
WebSocket, and health admission. Storage pressure returns retryable `507`
without sending new work upstream; a failed capacity probe returns retryable
`503`. This physical reserve is not a content or tenant quota.

## Project Lifecycle

### `init`

Install FlareBase from Git and initialize the project as shown in the [Quickstart](/docs/getting-started/quickstart). Once the project has npm scripts, use `npm run flarebase -- init [dir] [--no-dev]` to initialize another project with the same dependency.

### `build-app`

```bash
npm run flarebase -- build-app
npm run flarebase -- build-app --output ./dist/flarebase-app
```

Build a self-contained app bundle that no longer imports the source project's `flarebase.config.ts` or `functions/` tree at runtime.

The bundle includes the runtime scaffold, bundled config modules, bundled function entrypoints, admin assets, optional frontend assets, `wrangler.toml`, and `flarebase-app.json`.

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

`dev` is intentionally local-development only. It does not install the
production self-host gateway, authenticated control authority, durable schedule
supervisor, or bounded child-process-group shutdown. Use `docker run` or a
generated `pack` launcher for production self-hosting. The server package's
`dev:raw` script has the same development-only status.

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
plaintext values into `generated-config.ts`, the application bundle, or pack
artifacts.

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
quoted, dotted, and inline-table forms. Build-app, deploy dry-run, pack, and
live deploy all apply the same check. Only FlareBase's dedicated test config may
compile the test selector; only `flarebase dev` may inject the local selector.
The trusted local build permits its loopback sidecar port only when the
CLI-owned runtime mode is `local-development`. A runtime var, secret, env file,
or ambient shell value with either selector name never grants authority.

Deployment/control credentials are not application secrets. The selected application env file
and existing Worker-secret preflight reject Cloudflare account/API tokens,
npm and GitHub tokens. Supply them only to the CLI process. The sole
exception is the explicit self-destruct opt-in, which maps the selected scoped
token to `CF_API_TOKEN`/`CF_ACCOUNT_ID`; the original credential name is never
uploaded.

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
The Dashboard self-destruct flow also verifies the ID. Neither legacy records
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
npm run flarebase -- logs --filter status:500
npm run flarebase -- logs --name my-worker
```

Stream logs from the deployed Worker.

| Flag | Description |
| --- | --- |
| `--format <format>` | Output format (`json` or default pretty-print) |
| `--filter <filter>` | Filter expression (e.g., `status:500`) |
| `--name <name>` | Worker name, auto-detected from wrangler.toml |

### `upgrade`

~~~bash
npm run flarebase -- upgrade v0.5.0 --check
npm run flarebase -- upgrade v0.5.0
~~~

Provide a Git release tag to update the dependency and npm lockfile. Use `--check` to inspect the chosen tag before installing.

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

Load fixture data into business tables in the target project’s primary database. Use `--url` for an explicit server.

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

### `docker`

```bash
npm run flarebase -- docker build
npm run flarebase -- docker build --context-only
npm run flarebase -- docker run --env-file .env.container
npm run flarebase -- docker run --env-file .env.container --port 3000 --detach
npm run flarebase -- docker run --env-file .env.container --bootstrap-admin-email admin@example.com
```

Build and run the self-hosted Docker image.

When `frontend.directory` is configured, `docker build` copies that prebuilt bundle into the image and `docker run` serves it on the same origin as the API.

`docker build` first creates a portable app bundle under `.flarebase/targets/docker-app`, then builds the image from that bundle-centric runtime layout.

Use `docker build --context-only` to prepare the portable bundle and the synthetic context under `.flarebase/targets/docker-context` without requiring or invoking a local Docker daemon. This is useful when another tool, host, or CI builder will build the image.

If the project Dockerfile needs additional build-time files, place them under a project-level `docker-context/` directory. FlareBase copies its contents into the synthetic context after generating the portable bundle. `Dockerfile`, `.dockerignore`, and `.flarebase/` remain generator-owned; matching entries under `docker-context/` are ignored so they cannot replace the generated build inputs.

A custom Dockerfile's final stage must preserve the generated protected
entrypoint. Build validates the final-stage Dockerfile command, the built
image's effective JSON `Entrypoint`/`Cmd`, and the required files inside an
isolated read-only container. Shell-form, missing, shadowed, or raw Wrangler
commands that bypass `.flarebase/self-host/self-host-docker-entrypoint.mjs` fail
the build instead of producing an unsupported production image.

### `pack`

```bash
npm run flarebase -- pack
npm run flarebase -- pack --output ./dist/my-app
npm run flarebase -- pack --format dir
npm run flarebase -- pack --format portable
npm run flarebase -- pack --format archive
```

Create a runnable artifact from the same self-contained app bundle produced by `build-app`.

Use `--format portable` to wrap that runnable bundle for the current platform:

- macOS: `.app` bundle with an embedded Node runtime
- Linux and Windows: self-contained portable directory with an embedded Node runtime and platform wrapper script

Use `--format archive` when you want a single distributable file built from that portable wrapper:

- macOS and Windows: `.zip`
- Linux: `.tar.gz`

If `frontend.directory` is configured, the packed artifact also includes the merged runtime assets for that prebuilt bundle. Backend-only projects still pack correctly without any frontend configured.

`pack` also copies the runtime dependencies needed by the generated bundle, rewrites the artifact `wrangler.toml` for local execution, and emits launcher entrypoints:

- `launcher.mjs` for the cross-platform Node launcher
- `run.sh` for Unix-like shells
- `run.cmd` for Windows shells

These launchers bind to `127.0.0.1` by default and persist local state in an
app-specific data directory unless you override it with `--data-dir` or
`--persist-to`. Runtime application variables come from
an explicit `--env-file` (or `FLAREBASE_ENV_FILE`), standard FlareBase runtime
keys in the launcher's process environment, and custom process keys named by
`FLAREBASE_RUNTIME_ENV_ALLOWLIST` (a comma-separated list). Other ambient shell,
package-manager, CI, and tooling variables are not forwarded automatically;
put a deliberately required value in the explicit env file or allowlist it by
name instead.

The launcher materializes those bindings in a temporary, owner-only
`.dev.vars` file inside its runtime data directory. It writes the file
atomically with mode `0600` on Unix-like systems and removes the file after a
normal exit or launch failure.

Before binding its public port, the launcher validates one coherent generated
runtime generation (manifest plus asset byte lengths and SHA-256 digests),
starts Wrangler on loopback HTTP, and accepts readiness only from the exact
instance that presents its fresh control secret. It validates durable schedule
state and runs the manifest-derived supervisor before opening the gateway. The
gateway is the only external listener; direct HTTP and WebSocket requests to
internal or scheduled control paths receive `404`. Use `LOCAL_PROTOCOL=https`
with `HTTPS_CERT_PATH` and `HTTPS_KEY_PATH` for direct TLS. For a
TLS-terminating proxy, configure the launcher's
[proxy trust settings](/docs/getting-started/self-hosting#3-https-reverse-proxy).
The gateway normalizes forwarding metadata and injects its own internal proof
before each HTTP or WebSocket request reaches the Worker.

`GET /__flarebase/health` is the launcher readiness endpoint. It returns schema
version 1, `200` with `outcome: "ok"` or `"degraded"` only when external
admission is open and the scheduler is structurally ready, and `503` with
`outcome: "blocked"` otherwise. Application health routes are separate checks.

For packed launchers, the default runtime model is now:

- stable high local port derived from the app name instead of always using `8787`
- single-instance attach behavior by default
- OS app-data storage by default
  macOS: `~/Library/Application Support/<app>`
  Linux: `${XDG_DATA_HOME:-~/.local/share}/<app>`
  Windows: `%LOCALAPPDATA%\\<app>`
- explicit overrides via `--port`, `--data-dir`, and `--persist-to`

Archive mode is the current single-file distribution path. Native `.exe` and `AppImage` launcher binaries are still future work.

## Static Frontend Config

```ts title="flarebase.config.ts"
import { defineConfig } from 'flarebase';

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

Build the frontend first. Commands such as `dev`, `deploy`, `docker build`, and `pack` then use this config when serving or bundling it.

| Field | Meaning |
| --- | --- |
| `directory` | Required build output directory to serve |
| `mountPath` | Optional URL prefix for the bundle, default `/` |
| `spaFallback` | Optional SPA navigation fallback to `index.html` for HTML requests |
| `headers` | Optional string response headers for successfully served frontend assets |

FlareBase does not run your frontend build command. Build the bundle first, then run the runtime or packaging command you want.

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
