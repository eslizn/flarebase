---
sidebar_position: 0
sidebar_label: Overview
slug: /architecture
---

# Architecture Overview

How FlareBase processes every request — from HTTP entry to the correct storage backend.

## High-Level Architecture

```
Client SDK ──HTTP/WS──▶ Worker (Hono)
                            ├─▶ D1 (DB): business, auth, and operational data
                            ├─▶ Durable Objects: realtime, rooms, OAuth, and logs
                            ├─▶ R2: file storage
                            └─▶ KV: ephemeral state and caches
```

A single Worker routes requests to the right service. Application tables are
served from the primary D1 binding, not from separate Durable Objects. The
Worker exposes only the business tables declared by the application and its
plugins; internal storage is owned by the corresponding services.

## Runtime Ports and Adapters

The runtime uses capability contracts in `packages/ports`. Implementations
live in `packages/adapters`, and the shipped `flarebase/platforms/cloudflare`
preset wires those services to Cloudflare bindings. Docker and Pack use the
built Worker with a self-host launcher. They are not separate Node or
PostgreSQL database adapters.

## Request Lifecycle

### Middleware Chain

Every HTTP request passes through a strict middleware chain before reaching any backend:

```
Request
  │
  ▼
Error Handler ─── Global error boundary, catches all exceptions
  │
  ▼
Logger ─────────── Request/response logging
  │
  ▼
CORS ───────────── Cross-origin resource sharing
  │
  ▼
Rate Limit ─────── 2-tier: software counter + Cloudflare Binding ceiling
  │
  ▼
Auth ───────────── JWT verification and session authority checks [/api/*]
  │
  ▼
Internal Guard ─── Restricts internal endpoints [/internal/*]
  │
  ▼
Route Handler ──── Routes to the feature's configured service
                   (table handlers authorize operations and rows)
```

Auth supplies the principal before the table handler evaluates access rules.
The table handler checks the requested table and scope, then applies row rules
for ordinary clients. `release: true` denies client operations whose rules are
missing.

### Request → Primary Table

A call such as `GET /api/db/tables/notes` resolves `notes` against
`database.tables`, applies the caller's authorization, and uses the primary
D1 database. Query filters do not replace the read rule. A successful write
can publish a Live notification after it commits; a rolled-back write cannot.

## Durable Object Types

### Auth (D1-First, DO-Coordinated OAuth)

Users, sessions, OAuth identities, MFA and passkeys live in primary D1.
The `AUTH` Durable Object handles only short-lived sign-in and account-link
state, completing tickets with fenced claims. State is consumed atomically
and KV cannot provide a fallback. Ordinary password login and table requests
do not use this OAuth coordinator.

### DatabaseLiveDO

Manages real-time DB subscription streaming and server-side broadcast via Cloudflare's **Hibernation API**:

| Responsibility    | Details                                                  |
| ------------------ | -------------------------------------------------------- |
| Subscriptions      | Collection change notifications with server-side filters |
| Server broadcast   | HTTP-based broadcast via `/api/db/broadcast`             |
| Hibernation        | Idle connections can hibernate and re-register filters on wake |

### RoomsDO

Server-authoritative real-time state channel for multiplayer games, collaborative editing, and live dashboards:

| Responsibility | Details                                                  |
| -------------- | -------------------------------------------------------- |
| Room state     | Shared, player, and server state areas                   |
| Members        | Online/offline user tracking per room (replaces presence)|
| Signals        | Arbitrary message passing between connected clients      |
| Hibernation    | Idle rooms can hibernate; room state uses DO Storage     |

## Auxiliary Storage

| Service | Role                                | Examples                                                                                                    |
| ------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **D1**  | Primary database (DB)               | Auth data, primary business tables, scheduled delivery and deployment leases |
| **DO**  | Atomic OAuth coordinator            | Key-sharded, five-minute sign-in/link state and one-minute browser continuations                            |
| **KV**  | Ephemeral state cache               | Short-lived WebSocket pending gates, multipart upload tracking, email caches, push delivery logs |
| **R2**  | File storage                        | User uploads, signed URLs, multipart uploads                                                                |

Most KV usage in FlareBase is ephemeral or cache-like. Keep durable business
records in primary D1 and actor state in the actor's storage.

## Deployment and Development Modes

The same application bundle has one hosted and two self-hosted deployment
options, plus a local development runtime:

| Mode                  | Command                               | Runtime               | Best For                        |
| --------------------- | ------------------------------------- | --------------------- | ------------------------------- |
| **Edge**              | `npm run flarebase -- deploy --env-file .env.worker` | Cloudflare Workers | Hosted Worker                   |
| **Docker**            | `npm run flarebase -- docker run --env-file .env.container` | workerd in container | Self-hosted, named volume   |
| **Pack artifact**     | `npm run flarebase -- pack --format portable` | workerd + launcher    | Self-hosted without a container |
| **Local development** | `npm run flarebase -- dev --env-file .env.local` | workerd via Miniflare | Hot reload and local iteration |

Runtime input files are selected explicitly, not by deployment stage.
Self-hosting uses the generated Docker or Pack launcher; `dev` is not a
deployed process manager.

## Next Steps

- [**Isolation & Multi-tenancy**](/docs/why-flarebase/data-isolation) — How row-level access rules isolate data in the primary database
- [**Security Model**](./security-model.md) — 3-stage membership verification and attack prevention
- [**Cost Analysis**](/docs/why-flarebase/cost-analysis) — Which requests and resources to measure
- [**Authentication Architecture**](./auth-architecture.md) — D1-first auth architecture and token lifecycle
- [**Database Internals**](./database-internals.md) — Lazy Schema Init, migrations, transactions, and UUID v7
- [**Database Subscriptions & Room Internals**](./database-live-internals.md) — WebSocket Hibernation, RESYNC, and server-authoritative rooms
- [**Deployment Architecture**](./deployment.md) — 3 deployment modes and config injection
- [**Rate Limiting**](./rate-limiting.md) — 2-layer defense, auth-specific protection, and WebSocket DDoS gate
