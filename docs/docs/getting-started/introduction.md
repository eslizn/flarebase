---
sidebar_position: 0
slug: /getting-started
---

# Introduction

**FlareBase** is an open-source edge-native BaaS built on Workers, Durable Objects, D1, and R2. Auth, Database, Realtime, Storage, and Functions share one serverless edge architecture, with one primary D1 database per deployment. Develop locally on Node.js, then run the built app with Docker or a Pack artifact, or deploy globally on Cloudflare's edge. No vendor lock-in, MIT licensed.

## Why FlareBase?

| | Firebase | Supabase | PocketBase | **FlareBase** |
|---|---|---|---|---|
| **Database** | NoSQL (Firestore) | PostgreSQL | SQLite | **D1 (SQLite)** |
| **Auth Cost** | $275/100K MAU | Included in $25/mo | Free | **Free** |
| **Cold Start** | ~200ms | ~500ms | N/A | **~0ms** |
| **Egress** | $0.12/GB | $0.09/GB | Server-dependent | **$0** |
| **Self-Host** | No | Complex | Single binary | **Docker + Pack** |
| **Live Subscriptions** | Yes | Yes | Yes | **Yes** |
| **Edge Deploy** | No | No | No | **Yes** |
| **Open Source** | No | Yes (AGPL) | Yes (MIT) | **Yes (MIT)** |

### One Primary Database

Define application tables under `database.tables`. Each deployment uses a
single D1 binding for application and internal data. Use access rules and
trusted writes to isolate rows by user or workspace. See
[Data Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation).

### Runs Everywhere

Deploy your backend in whichever way suits your project:

| Mode | Command | Requirements | Best For |
|---|---|---|---|
| **Cloud Edge** | `npm run flarebase -- deploy` | Cloudflare account | Production, global low-latency |
| **Docker** | `npm run flarebase -- docker run` | Docker | Self-hosted, single container |
| **Pack artifact** | `npm run flarebase -- pack --format portable` | Target platform | Self-hosted without Docker |
| **Local development** | `npm run dev` | Node.js | Hot reload and local iteration |

Cloud Edge and the generated Docker/pack launchers run the same built
application contract. `dev` is the local iteration surface. No vendor lock-in.

### Costs Scale with Compute, Not Users

Start free, scale without fear. No per-user auth charges. No egress or bandwidth fees on the Cloudflare edge stack FlareBase builds on. Idle instances cost $0 through DO hibernation. Deploy core services to Cloudflare's edge on the Free plan, then scale up with the $5/month paid plan (account-level — covers unlimited projects). Optional products like R2 still need a one-time billing setup before first use. Or self-host for free.

### ~0ms Cold Starts

Built on [workerd](https://github.com/cloudflare/workerd), so requests hit V8 isolates instead of waiting for containers to boot.

### Fully Open Source

MIT licensed. Export your data anytime. Run it anywhere.

## Core Features

- **Database** -- SQLite-backed storage across D1 and Durable Objects, with full SQL support including JOINs, FTS5 full-text search, and automatic schema management.

- **Authentication** -- Email/password, OAuth (14 providers: Google, GitHub, Apple, Discord, Microsoft, Facebook, Kakao, Naver, X, Reddit, Line, Slack, Spotify, Twitch), and anonymous auth. PBKDF2 password hashing via Web Crypto API.

- **Database Subscriptions** -- WebSocket-based `onSnapshot` subscriptions for live data changes with server-side filtering. Hibernation API for cost efficiency.

- **Room** -- Server-authoritative state synchronization with built-in members (presence) and signals (pub/sub). Ideal for multiplayer, collaboration, coordination, and real-time workflows.

- **Storage** -- R2-backed file storage with $0 egress, signed URLs, multipart upload with resume, and per-bucket access rules.

- **Functions** -- Database triggers (`insert`, `update`, `delete`), authentication triggers (`beforeSignUp`, `onTokenRefresh`, etc.), cron-scheduled functions, and HTTP endpoints.

- **Push Notifications** -- Register devices, send to users/topics/devices, and broadcast. Managed via Service Key API.

- **Admin Dashboard** -- Built-in management UI at `/admin` for browsing data, managing users, and monitoring your backend.

## Architecture

```
Client SDK ──→ Worker (Hono) ──→ D1 (primary business and auth database)
                               ──→ Durable Objects (realtime, rooms, OAuth coordination, logs)
                               ──→ R2 (file storage)
                               ──→ KV (ephemeral state and caches)
```

The same built application contract runs on cloud edge, the generated Docker container, and the generated Pack launcher. `npm run dev` is the local development entry point; the generated self-host launchers provide the production lifecycle. KV and R2 are emulated by the self-host runtime.

## SDK Support

FlareBase includes JavaScript and TypeScript SDKs for Web, Node.js, and React Native. Install the pinned Git dependency once and import the appropriate entry point. See the [SDK Overview](/docs/sdks).

## Next Steps

- [**Quickstart**](/docs/getting-started/quickstart) -- Get running in 5 minutes
- [**Use FlareBase With AI**](/docs/getting-started/ai) -- Route agents to the right SDK and trust boundary
- [**Configuration**](/docs/getting-started/configuration) -- Set up your `flarebase.config.ts`
- [**Deployment**](/docs/getting-started/deployment) -- Choose your deployment mode
