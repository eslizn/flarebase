---
sidebar_position: 5
---

# Deployment Architecture

FlareBase uses Workers APIs directly. The same application can run locally via Wrangler and Miniflare, as a standalone workerd container, or on managed Cloudflare Workers.

## Deployment and Local Development

| Target | Entry point | Runtime |
|---|---|---|
| **Cloudflare Edge** | `npm run flarebase -- deploy --env-file .env.worker` | Hosted Cloudflare Worker |
| **Local development** | `npm run flarebase -- dev --env-file .env.local` | Miniflare with an isolated local state slot |
| **Self-host (experimental)** | [workerd Docker template](/docs/getting-started/workerd-self-host) | Standalone workerd with state on a named volume |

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
  └─ 5. The Worker initializes configured D1 and DO tables on demand
```

This means config changes require a redeployment — there is no runtime config fetch. This is intentional: config defines your schema and security rules, so changing it is equivalent to a schema migration and should go through a deploy cycle.

```typescript
// flarebase.config.ts — evaluated at build time
import { defineConfig } from '@eslizn/flarebase';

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

### DO Bindings (Provisioned On Demand)

Built-in SQLite Durable Objects are injected into the staged `wrangler.toml` only when the corresponding feature is enabled in `flarebase.config.ts` (existing projects with manual `v1`/`v2` declarations remain supported):

| Binding Name | Class | Trigger in `flarebase.config.ts` | Role |
| ------------ | ----- | -------------------------------- | ---- |
| `AUTH` | `AuthDO` | `auth.allowedOAuthProviders` / `auth.oauth` | Key-sharded, atomically consumed OAuth state and link continuations |
| `DATABASE_LIVE` | `DatabaseLiveDO` | `databaseLive` (unless `enabled: false`) | DB subscription streaming and server broadcast |
| `ROOMS` | `RoomsDO` | `room` | Room state, presence, broadcast channels |
| `LOGS` | `LogsDO` | `analytics.logs: 'do'` | Request log aggregation and custom events |
| `TABLE_STORAGE` | `TableStorageDO` | Any table with `storage: 'do'` | Per-table SQLite Durable Object storage |
| `ACTORS` | `ActorDO` | `actors` | Keyed stateful actors with SQLite storage and alarms |

## Cloudflare Edge Deployment

The FlareBase CLI’s production deployment workflow provisions and publishes to managed Cloudflare Workers. It does not operate the standalone container.

```bash
npm run flarebase -- deploy --env-file .env.worker
```

The deploy process:

1. Stage the Worker and collect the managed schedule inventory from filesystem functions, plugin functions, `cloudflare.extraCrons`, and system schedules
2. Provision or verify ownership of the primary `DB` binding and the configured managed KV, R2, and Vectorize resources. Explicit external resources are bound, not adopted for cleanup.
3. For managed Turnstile, hold a deployment lease in primary D1 while publishing the Worker and finalizing the allowed hostnames.
4. Generate a temporary `wrangler.toml` with the resource bindings and the canonical, deduplicated cron expressions from that inventory.
5. Run `wrangler deploy` and record the deployed resource identities.

The CLI decides which resources it owns, records pending operations before
creation, and checks that the recorded identities still match before reuse or
deletion. The CLI handles Wrangler and Cloudflare
management calls. It is not part of the Worker or browser preset.

Notes on config ownership:

- Source files and evaluated `flarebase.config.ts` declarations are build inputs. The CLI derives managed cron triggers from the same inputs it stages for deployment.
- `wrangler.toml` is treated as the base Cloudflare runtime template for Worker-level settings such as the Worker name, compatibility flags, assets, and advanced Wrangler-only fields.
- `wrangler.toml` `[triggers]` is generated deploy input, not a manually merged schedule registry.
- `cloudflare.extraCrons` adds extra wake-ups for the Worker's `scheduled()` handler; it does not automatically route execution into a specific App Function.
- Worker cron events use a delivery ledger in primary D1. A cron event runs only the targets configured for that expression, even if another expression matches the same minute. Redelivery skips a previously successful attempt; ambiguous timeouts are not automatically rerun.

Infrastructure services:

- **D1**: Cloudflare's distributed SQLite (primary DB for auth, business tables, and retained operational data)
- **KV**: Cloudflare KV (ephemeral caches, pending WebSocket slots, and push delivery logs)
- **R2**: Cloudflare R2 file storage
- **DO Storage**: Room state, realtime and analytics services, short-lived OAuth coordination, keyed application actors, and business tables explicitly configured with `storage: 'do'`.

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

## Local Development with Miniflare

This development mode runs workerd via Miniflare directly on the host machine:

```bash
npm run flarebase -- dev --env-file .env.local
```

Use it for fast local iteration and hot reload, not production. The server package's `dev:raw` command is also development-only.

Infrastructure services are emulated locally:

- D1 → Local SQLite files under the dev state directory printed by the CLI
- KV → Local file-based KV
- R2 → Local file-based storage
- Rate Limiting Bindings → Miniflare emulation

## Standalone workerd

The business project uses the same Worker and static assets staged for deployment. Wrangler compiles the upload locally; the [Docker template](/docs/getting-started/workerd-self-host) extracts the modules and runs them in the official workerd image. A mounted workerd config supplies local bindings and secrets. The runtime does not require a Cloudflare control-plane connection, a Miniflare dev process, or a framework adapter.

Make binding and resource names stable and keep the named volume across replacements. State from different environments is independent. The container is single-instance, and Cloudflare-managed resource operations, Vectorize, and other managed-only capabilities are not provided.

## Storage and Actor Boundaries

The Worker enforces authorization. By default, business tables share the
primary D1 binding with auth and control state. A table configured with
`storage: 'do'` uses its own SQLite Durable Object instead.

```text
Worker
  ├─ D1 (DB)                 Default business tables, authentication, and control state
  ├─ Table storage (DO)      Opt-in business tables
  ├─ Application actors (DO) Keyed state and alarms
  ├─ OAuth coordinator (DO)  Short-lived, one-time OAuth state
  ├─ Live hub (DO)          Subscriptions and custom broadcasts
  ├─ Room actors (DO)       Room state, members, and signals
  ├─ Logs actor (DO)        Request metrics and custom events
  └─ R2 / KV               File storage and key-value data
```

DO-backed tables still belong to the same deployment. Use separate
deployments for independent primary databases and resource ownership. See
[Data Isolation](/docs/why-flarebase/data-isolation) and
[Cost Analysis](/docs/why-flarebase/cost-analysis) for workload-sizing guidance.

## Next Steps

- [**Architecture Overview**](/docs/architecture) — High-level request lifecycle
- [**Database Internals**](./database-internals.md) — Schema management and transactions inside DOs
- [**Cost Analysis**](/docs/why-flarebase/cost-analysis) — Detailed cost comparison across deployment modes
