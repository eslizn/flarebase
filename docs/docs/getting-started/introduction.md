---
sidebar_position: 0
slug: /getting-started
---

# Introduction

**FlareBase** is a TypeScript backend for Cloudflare Workers, with authentication,
structured table access, realtime, object storage, and server-side functions.
Develop locally with Miniflare, then run the same built application on
Cloudflare, Docker, or a Pack artifact.

## One Primary Database

Define application tables under `database.tables`. Each deployment uses one
primary D1 binding for business tables, authentication, and control state.
Durable Objects handle stateful features such as Live and Room; they are not
per-tenant databases. Use access rules to isolate workspace rows and separate
deployments when you need independent resources. See
[Data Isolation](/docs/why-flarebase/data-isolation).

## Run the Same Application on Each Target

| Mode | Start here | Runtime |
|---|---|---|
| **Cloud Edge** | `npm run flarebase -- deploy --env-file .env.worker` | Cloudflare Workers |
| **Docker** | `npm run flarebase -- docker run --env-file .env.container` | workerd in a container with a named data volume |
| **Pack artifact** | `npm run flarebase -- pack --format portable` | Target-platform launcher and workerd, without Docker |
| **Local development** | `npm run dev -- --env-file .env.local` | Miniflare for local iteration |

The file names above are examples, not defaults. Start from the single
`.env.example`; select private inputs for each instance explicitly. See
[Runtime Variables and Secrets](/docs/getting-started/configuration#runtime-variables-and-secrets)
for process variables, secret handling, and defaults.

## Core Features

- **Database** -- Primary D1 storage with typed queries, reference expansion, full-text search, and atomic writes within one table. The public API does not execute raw SQL.

- **Authentication** -- Email/password, OAuth (14 providers: Google, GitHub, Apple, Discord, Microsoft, Facebook, Kakao, Naver, X, Reddit, Line, Slack, Spotify, Twitch), and anonymous auth. PBKDF2 password hashing via Web Crypto API.

- **Database Subscriptions** -- WebSocket-based `onSnapshot` subscriptions for live data changes with server-side filtering. Hibernation API for cost efficiency.

- **Room** -- Server-authoritative state synchronization with built-in members (presence) and signals (pub/sub). Ideal for multiplayer, collaboration, coordination, and real-time workflows.

- **Storage** -- R2-backed file storage with signed URLs, multipart upload with resume, and per-bucket access rules.

- **Functions** -- Database triggers (`insert`, `update`, `delete`), authentication triggers (`beforeSignUp`, `onTokenRefresh`, etc.), cron-scheduled functions, and HTTP endpoints.

- **Push Notifications** -- Register devices and send to users, topics, or devices through FCM. Sends use the Service Key API.

- **Admin Dashboard** -- Built-in management UI at `/admin` for browsing data, managing users, and monitoring your backend.

## Architecture

```
Client SDK ──→ Worker (Hono) ──→ D1 (primary business and auth database)
                               ──→ Durable Objects (realtime, rooms, OAuth coordination, logs)
                               ──→ R2 (file storage)
                               ──→ KV (ephemeral state and caches)
```

The same built application contract runs on cloud edge, the generated Docker container, and the generated Pack launcher. The local development entry point is `npm run dev -- --env-file .env.local`; the generated self-host launchers provide the deployed runtime lifecycle. KV and R2 are emulated by the self-host runtime.

## SDK Support

FlareBase includes JavaScript and TypeScript SDKs for Web, Node.js, and React Native. Install the pinned Git dependency once and import the appropriate entry point. See the [SDK Overview](/docs/sdks).

## Next Steps

- [**Quickstart**](/docs/getting-started/quickstart) -- Get running in 5 minutes
- [**Use FlareBase With AI**](/docs/getting-started/ai) -- Route agents to the right SDK and trust boundary
- [**Configuration**](/docs/getting-started/configuration) -- Set up your `flarebase.config.ts`
- [**Deployment**](/docs/getting-started/deployment) -- Choose your deployment mode
