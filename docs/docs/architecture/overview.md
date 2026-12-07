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

A single Worker routes requests to the right service. Application tables default to the primary D1 binding and can opt into SQLite Durable Object storage. The
Worker exposes only the business tables declared by the application and its
plugins; internal storage is owned by the corresponding services.

## Cloudflare Runtime

The Worker uses its Cloudflare bindings directly. D1 and SQLite Durable
Objects share the table API; tables opt into Durable Object storage with
`storage: "do"`. The CLI builds the Worker and manages Cloudflare resources
through Wrangler.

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

FlareBase uses one Workers runtime model. The host determines how bindings, ingress, and persistence are provided.

| Mode | Command |
| --- | --- |
| Cloudflare Workers | `npm run flarebase -- deploy --env-file .env.worker` |
| Local development | `npm run flarebase -- dev --env-file .env.local` |
| Self-host (experimental) | [Standalone official workerd image](/docs/getting-started/workerd-self-host) |

## Next Steps

- [**Isolation & Multi-tenancy**](/docs/why-flarebase/data-isolation) — How row-level access rules isolate data in the primary database
- [**Security Model**](./security-model.md) — 3-stage membership verification and attack prevention
- [**Cost Analysis**](/docs/why-flarebase/cost-analysis) — Which requests and resources to measure
- [**Authentication Architecture**](./auth-architecture.md) — D1-first auth architecture and token lifecycle
- [**Database Internals**](./database-internals.md) — Lazy Schema Init, migrations, transactions, and UUID v7
- [**Database Subscriptions & Room Internals**](./database-live-internals.md) — WebSocket Hibernation, RESYNC, and server-authoritative rooms
- [**Deployment Architecture**](./deployment.md) — Workers deployment and config injection
- [**Rate Limiting**](./rate-limiting.md) — 2-layer defense, auth-specific protection, and WebSocket DDoS gate
