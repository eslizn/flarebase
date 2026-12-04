---
sidebar_position: 5
---

# Deployment Architecture

How FlareBase runs the same application bundle across Cloudflare Edge and the
protected Docker/pack self-host launchers, with `flarebase dev` reserved for
local development.

## Deployment and Local Development

| Target | Entry point | Runtime |
|---|---|---|
| **Cloudflare Edge** | `npm run flarebase -- deploy --env-file .env.worker` | Hosted Cloudflare Worker |
| **Docker** | `npm run flarebase -- docker run --env-file .env.container` | workerd with a named data volume |
| **Pack artifact** | `npm run flarebase -- pack --format portable` | Protected host launcher and packaged workerd |
| **Local development** | `npm run flarebase -- dev --env-file .env.local` | Miniflare with an isolated local state slot |

These targets share the application bundle and table contract, but differ in
runtime bindings, trust boundaries, and state persistence. File names are
examples; each launcher takes explicit inputs. See
[Runtime Variables and Secrets](/docs/getting-started/configuration#runtime-variables-and-secrets).

## Config Injection

FlareBase configuration is defined in `flarebase.config.ts` and injected at **build time** via esbuild bundling:

```
npm run flarebase -- deploy --env-file .env.worker
  │
  ├─ 1. Read flarebase.config.ts
  ├─ 2. Validate the primary database catalog
  ├─ 3. Bundle project configuration and functions (esbuild)
  ├─ 4. Deploy bundled Worker
  └─ 5. The Worker initializes configured tables in the primary DB on demand
```

This means config changes require a redeployment — there is no runtime config fetch. This is intentional: config defines your schema and security rules, so changing it is equivalent to a schema migration and should go through a deploy cycle.

```typescript
// flarebase.config.ts — evaluated at build time
import { defineConfig } from 'flarebase';

export default defineConfig({
  database: {
    tables: {
      posts: {
        schema: { title: { type: 'string' }, body: { type: 'text' } },
        access: {
          read: () => true,
          insert: (auth) => auth !== null,
        },
      },
    },
  },
});
```

The public configuration and function code are bundled for the Worker.
The CLI stages selected application secrets with the Worker version instead
of embedding their values in the generated config. Supply Cloudflare control
credentials separately to the deploy process. In local dev, CLI-owned
bindings allow the dashboard editor to reload the current project; that
editing capability is not a deployment stage or a substitute for an access
rule. Test the intended `release` policy locally.

## DO Deterministic Hashing

Durable Object instances are identified by `idFromName()`, which uses **deterministic hashing** to map a string name to a persistent DO identity:

```
"database-live:hub"   → Live hub actor within this deployment
"lobby"               → actor for one Room ID within this deployment
```

This means:

- No mapping table is needed to find a DO — the name alone determines its identity and storage location
- Restarting the server or redeploying does not change which DO handles which data
- Docker volume persistence works because DO storage files are deterministically named

### DO Bindings

| Binding Name | Class        | Role                                                          |
| ------------ | ------------ | ------------------------------------------------------------- |
| `AUTH`       | `AuthDO`     | Key-sharded, atomically consumed OAuth state and link continuations |
| `DATABASE_LIVE` | `DatabaseLiveDO` | DB subscription streaming and server broadcast                |
| `ROOMS`      | `RoomsDO`    | Room state, presence, broadcast channels                      |
| `LOGS`       | `LogsDO`     | Request log aggregation and custom events                |

## Cloudflare Edge Deployment

The production deployment mode runs on Cloudflare Workers.

```bash
npm run flarebase -- deploy --env-file .env.worker
```

The deploy process:

1. Build the app bundle and its immutable managed-schedule manifest from filesystem functions, plugin functions, `cloudflare.extraCrons`, and system schedules
2. Provision or verify ownership of the primary `DB` binding and the configured managed KV, R2, and Vectorize resources. Explicit external resources are bound, not adopted for cleanup.
3. For managed Turnstile, hold a deployment lease in primary D1 while publishing the Worker and finalizing the allowed hostnames.
4. Generate a temporary `wrangler.toml` with the resource bindings and the canonical, deduplicated cron expressions from `flarebase-app.json`.
5. Run `wrangler deploy` and record the deployed resource identities.

The CLI decides which resources it owns, records pending operations before
creation, and checks that the recorded identities still match before reuse or
deletion. The Node-only `DeployPort` adapter handles Wrangler and Cloudflare
management calls. It is not part of the Worker or browser preset.

Notes on config ownership:

- Source files and evaluated `flarebase.config.ts` declarations are build inputs. The resulting `flarebase-app.json` schedule manifest is the single deploy/package authority for managed cron triggers.
- `wrangler.toml` is treated as the base Cloudflare runtime template for Worker-level settings such as the Worker name, compatibility flags, assets, and advanced Wrangler-only fields.
- `wrangler.toml` `[triggers]` is generated deploy input, not a manually merged schedule registry.
- `cloudflare.extraCrons` adds extra wake-ups for the Worker's `scheduled()` handler; it does not automatically route execution into a specific App Function.
- Worker cron events and the authenticated self-host launcher use the same delivery ledger in primary D1. A cron event runs only the targets configured for that expression, even if another expression matches the same minute. Redelivery skips a previously successful attempt; ambiguous timeouts are not automatically rerun.
- Docker and directory/portable pack manifests carry the same schedule manifest digest as the app bundle, so self-hosted runtimes do not rescan project source.
- Generated Docker and pack launchers verify the manifest plus SHA-256/byte contracts for the gateway, schedule supervisor, and Docker entrypoint before launch. They bind Wrangler to loopback HTTP, prove ownership through a fresh authenticated control secret, validate schedule state, run the first supervisor pass, and only then open the external gateway. Invalid regular schedule-state content is moved to one fixed `.corrupt` sibling and rebuilt through the manifest plus durable delivery authority; path, permission, or quarantine failures stay fatal. The gateway is the sole public listener and blocks every internal/scheduled control path for HTTP and WebSocket requests.
- Self-host launchers log each initial schedule outcome once. Later successful passes stay quiet; failed or ambiguous attempts remain error-level records with their target and boundary identity, and the first later success for that target emits one recovery record.
- `flarebase dev` and the server package's `dev:raw` command are development tools, not claimed self-host deployment launchers. They intentionally omit the external gateway and long-lived self-host schedule supervisor. Cloudflare deploys instead use provider cron events; production self-hosting must use the generated Docker or pack launcher.

Infrastructure services:

- **D1**: Cloudflare's distributed SQLite (primary DB for auth, business tables, and retained operational data)
- **KV**: Cloudflare KV (ephemeral caches, pending WebSocket slots, and push delivery logs)
- **R2**: Cloudflare R2 file storage
- **DO Storage**: Room state, realtime and analytics services, and short-lived OAuth coordination. Business tables do not live in Durable Objects.

### Post-Deploy Verification

Treat deployment success and application readiness as separate checks.

After `flarebase deploy`, verify both:

- A public route such as `GET /api/functions/ping`
- A service-key-backed admin path that touches managed resources, such as `admin.auth.listUsers()`

This catches broken D1/KV/resource wiring that a public-only smoke test can miss.

Deploy also writes `.flarebase/cloudflare-deploy-manifest.json`. That manifest is the project-scoped source of truth for managed Cloudflare resources and is used later by cleanup and destroy flows.

Destroy requires a valid Lean Core manifest and verifies the recorded account,
Worker immutable ID, and each managed resource's identity before deleting
anything. It does not remove external bindings or adopt resources by name.
The CLI only purges objects from a verified non-empty R2 bucket if you
explicitly pass `--purge-storage`.

Automatically named D1 databases, managed KV namespaces, and managed Vectorize
indexes use Worker-scoped names. A name is not proof of ownership. Keep the
completed manifest and any pending ownership records together with the project
when retrying a failed deployment. An older deployment is not adopted by 1.0.

Provisioning is fail-closed. FlareBase must successfully list and validate the
current resource inventory, create or resolve every requested binding, and
parse every returned resource ID before Wrangler can publish the Worker. An
authentication error, timeout, malformed Wrangler response, unsupported plan,
or failed resource creation aborts deployment rather than publishing a Worker
with partial bindings.

## Docker Deployment

A single container includes the full FlareBase stack — no sidecars, no external databases, no docker-compose orchestration:

```bash
npm run flarebase -- docker run --env-file .env.container
```

The generated container exposes only the gateway port. Wrangler listens on a
separate loopback-only HTTP port, and the container will not open external
admission if the authenticated runtime readiness check, runtime-asset digest,
schedule manifest, or non-recoverable schedule-state filesystem/quarantine
check fails. Invalid regular schedule-state content is quarantined and rebuilt
before admission. `LOCAL_PROTOCOL=https`
terminates TLS at this gateway and requires `HTTPS_CERT_PATH` plus
`HTTPS_KEY_PATH`. When a reverse proxy terminates TLS, configure
[proxy trust](/docs/getting-started/self-hosting#3-https-reverse-proxy) for
your ingress. The gateway derives the client, protocol, and host from that
trust boundary and injects a fresh internal proof into each Worker request.

Custom Dockerfiles remain supported only when the final image still launches
the generated protected entrypoint. `flarebase docker build` checks the final
Dockerfile stage, the built image's effective JSON `Entrypoint`/`Cmd`, and the
required bundle files. A shell-form command, a later command that shadows the
entrypoint, or an image that bypasses
`.flarebase/self-host/self-host-docker-entrypoint.mjs` is rejected. Raw custom
Wrangler containers are outside the supported production self-host contract.

### Persistence Path Mapping

All state persists under a single `/data` directory, which maps to a Docker Named Volume:

| Data              | Path           | Description                                       |
| ----------------- | -------------- | ------------------------------------------------- |
| D1 (Primary)      | `/data/v3/d1/` | DB: auth, business tables, scheduled delivery, and deployment leases |
| DO SQLite         | `/data/v3/do/` | Actor state for rooms, presence, and OAuth        |
| KV (internal)     | `/data/v3/kv/` | Caches, pending WebSocket slots, push delivery logs |
| R2 (files)        | `/data/v3/r2/` | Uploaded files                                    |
| KV (user-defined) | `/data/v3/kv/` | User-defined KV namespaces                        |

To recreate the same Docker deployment, retain both the named `/data` volume and its original `FLAREBASE_DOCKER_DEPLOYMENT_ID`. The entrypoint checks the data format and ownership marker before opening persistent storage. Use a new empty volume for the first 1.0 install; a populated 0.5 volume is never adopted.

### Docker Operations

```bash
# Build the container
npm run docker:build

# Run with persistent storage
npm run docker:run -- --env-file .env.container

# Or manually with Docker
docker run \
  --mount type=volume,source=flarebase-data,target=/data,volume-nocopy \
  --env-file .env.container \
  -p 127.0.0.1:8787:8787 \
  flarebase:latest
```

To manage the same image with Compose, see the [Docker self-hosting guide](/docs/getting-started/self-hosting).

### Environment Configuration

| Context              | Secrets Source                          |
| -------------------- | --------------------------------------- |
| Cloudflare Edge      | Workers Secrets (`wrangler secret put`) |
| Local CLI            | Explicit `--env-file` or process variables |
| Docker               | Explicit `--env-file` or platform variables |

### Health Check

Docker and pack gateways expose `GET /__flarebase/health` as the protected
runtime readiness endpoint. The Docker image built by `npm run docker:build` includes a health check against this endpoint. Compose uses it when you run `docker compose up -d --wait`.

The response uses schema version 1 and reports `outcome: "ok"` or
`"degraded"` with the scheduler status when admission and structural scheduler
readiness are available. It returns `503` with `outcome: "blocked"` before
admission, after a structural scheduler failure, or during shutdown. A
degraded item is visible but does not make the structurally healthy runtime
unreachable. `/api/health`, when your app defines it, remains an application
check rather than launcher readiness. For release verification, also call a
real function route and at least one service-key-backed admin check.

## Local Development with Miniflare

This development mode runs workerd via Miniflare directly on the host machine:

```bash
npm run flarebase -- dev --env-file .env.local
```

Use it for fast local iteration and hot reload. It does not install the
production self-host gateway, authenticated control plane, durable schedule
supervisor, or bounded shutdown ownership. For a Node-distributed production
artifact, use `npm run flarebase -- pack`; for a container, use
`npm run flarebase -- docker run --env-file .env.container`. The server package's `dev:raw` command is also a
development tool and is not a supported production launcher.

Infrastructure services are emulated locally:

- D1 → Local SQLite files under the dev state directory printed by the CLI
- KV → Local file-based KV
- R2 → Local file-based storage
- Rate Limiting Bindings → Miniflare emulation

## Storage and Actor Boundaries

The Worker enforces authorization and routes business, auth, and control
operations to the primary D1 binding. They share its capacity and failure
domain within a deployment. The other bindings have separate roles:

```text
Worker
  ├─ D1 (DB)                 Business tables, authentication, and control state
  ├─ OAuth coordinator (DO)  Short-lived, one-time OAuth state
  ├─ Live hub (DO)          Subscriptions and custom broadcasts
  ├─ Room actors (DO)       Room state, members, and signals
  ├─ Logs actor (DO)        Request metrics and custom events
  └─ R2 / KV               File storage and key-value data
```

Separate deployments are required for independent physical databases,
resource ownership, or failure domains. See
[Data Isolation](/docs/why-flarebase/data-isolation) and
[Cost Analysis](/docs/why-flarebase/cost-analysis) for workload-sizing guidance.

## Next Steps

- [**Architecture Overview**](./overview.md) — High-level request lifecycle
- [**Database Internals**](./database-internals.md) — Schema management and transactions inside DOs
- [**Cost Analysis**](/docs/why-flarebase/cost-analysis) — Detailed cost comparison across deployment modes
