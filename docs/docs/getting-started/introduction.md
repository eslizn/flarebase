---
sidebar_position: 0
slug: /getting-started
---

# Introduction

**FlareBase** is a TypeScript backend for Cloudflare Workers, with authentication,
structured table access, realtime, object storage, and server-side functions.
Develop with Wrangler and Miniflare. Deploy to managed Cloudflare Workers or run a compatible single-instance project on the official workerd container.

## One Primary Database

Define application tables under `database.tables`. Each deployment uses one
primary D1 binding for business tables, authentication, and control state.
Durable Objects handle stateful features such as Live and Room; they are not
per-tenant databases. Use access rules to isolate workspace rows and separate
deployments when you need independent resources. See
[Data Isolation](/docs/why-flarebase/data-isolation).

## Choose Where to Run

| Mode | Start here | Runtime |
|---|---|---|
| **Local development** | `npm run dev -- --env-file .env.local` | Wrangler’s Miniflare, with isolated local state |
| **Cloudflare Workers** | `npm run flarebase -- deploy --env-file .env.worker` | Cloudflare-managed bindings and infrastructure |
| **Self-host (experimental)** | [Build an image](./workerd-self-host.md) | Official standalone workerd image and a persistent volume |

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

Use `npm run dev -- --env-file .env.local` for local development. Wrangler emulates bindings such as D1, KV, and R2 locally.

## SDK Support

FlareBase includes JavaScript and TypeScript SDKs for Web, Node.js, and React Native. Install the pinned Git dependency once and import the appropriate entry point. See the [SDK Overview](/docs/sdks).

## Next Steps

- [**Quickstart**](/docs/getting-started/quickstart) -- Get running in 5 minutes
- [**Use FlareBase With AI**](/docs/getting-started/ai) -- Route agents to the right SDK and trust boundary
- [**Configuration**](/docs/getting-started/configuration) -- Set up your `flarebase.config.ts`
- [**Deployment**](/docs/getting-started/deployment) -- Choose your deployment mode
