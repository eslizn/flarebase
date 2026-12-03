---
sidebar_position: 100
sidebar_label: FAQ
---

# FAQ

## What drives the cost of a FlareBase deployment?

FlareBase does not add a per-user license fee. Cloudflare or your self-hosting
provider still charges for infrastructure. Model D1 operations and storage,
Worker requests, realtime traffic, and file storage separately. See the
[cost analysis](/docs/why-flarebase/cost-analysis) for worked scenarios rather
than treating them as a quote for your app.

## Why is FlareBase fast?

The Worker runs application logic close to callers and uses D1 for business
and identity records. End-to-end latency still depends on database placement,
query shapes, indexes, and authorization. Measure the workload on the target
deployment; local workerd measurements do not predict hosted latency.

## Am I locked into Cloudflare?

No. FlareBase runs on [workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source JavaScript runtime. The same code runs in three environments:

| Mode        | Command                   | Requires Cloudflare? |
| ----------- | ------------------------- | :------------------: |
| **Edge**    | `npm run flarebase -- deploy`     |         Yes          |
| **Docker**  | `npm run flarebase -- docker run` |          No          |
| **Node.js** | `npm run flarebase -- dev`        |          No          |

Same code, same behavior. You can start on Docker, move to Edge later, or go back; moving data between environments is an operator-managed task. There's no proprietary API or data format.

## How much does it cost to self-host with Docker?

Budget for the host, persistent storage, backups, and network usage. CPU
and memory needs depend on requests, database work, and simultaneous
realtime connections. Use the
[Self-Hosting Guide](/docs/getting-started/self-hosting) to launch a dedicated
instance and size it with your workload.

## When should I use FlareBase instead of Firebase / Supabase / PocketBase?

FlareBase fits applications that want a D1-backed table API, TypeScript access
rules, realtime Rooms, and a common application bundle for Cloudflare and
self-hosting. Choose a different stack if you require PostgreSQL extensions,
arbitrary SQL from application clients, or cross-table transactions exposed
through a public API.

## What limits write throughput?

Application writes share the primary D1 database with authentication and
operational data. They do not automatically scale into separate databases
per workspace. Test the mix of sign-ins, reads, writes, and batches your app
expects. See [Database Limits](/docs/database/limits).

## Can I migrate from Firebase or Supabase?

Yes. See the [Migration Guide](/docs/guides/migration) for step-by-step instructions covering schema conversion, data export/import, auth provider setup, and SDK replacement for both Firebase and Supabase.

## Is FlareBase open source?

Yes. FlareBase is MIT licensed. The server, the JavaScript and TypeScript SDKs, the CLI, and the admin dashboard are all open source. You can self-host with no restrictions.

## Is it production-ready?

FlareBase is under active development. The core features — Database, Auth, Storage, Functions, Room, Push — are implemented and tested (2,020+ integration tests, 10-layer defense system including mutation testing). That said, evaluate it for your use case and risk tolerance. The project uses semantic versioning and documents breaking changes.

## What database does FlareBase use?

Each deployment uses one primary D1 database for application tables and
internal services. Configure application tables in `database.tables`.
The table API supports filtering, related records, atomic batches, and
FTS5 search; it does not expose arbitrary SQL or internal auth tables.

## How does multi-tenancy work?

Store the tenant or workspace ID on each owned row, then enforce membership
through access rules and trusted writes. Separate FlareBase deployments are
needed if tenants require separate physical databases or failure domains.
See [Data Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation).

## How does auth work? Is it really free?

There is no FlareBase per-MAU license fee. Infrastructure usage is still billed
by Cloudflare or borne by your self-hosted deployment:

1. The primary D1 binding (`DB`) stores durable auth records such as users,
   sessions, OAuth accounts, and email tokens.
2. OAuth uses the `AUTH` Durable Object to coordinate one-time state and link
   continuations. It does not fall back to KV.
3. The Worker verifies bearer-token signatures and checks session authority
   against D1 where required. Ordinary password login does not use the OAuth
   coordinator.

FlareBase does not charge a per-MAU license fee, but Cloudflare or self-hosted
infrastructure usage still applies. Auth methods include email/password, Magic
Link, Email OTP, Passkeys (WebAuthn), 14 OAuth providers, Phone/SMS, Anonymous,
and MFA/TOTP. See [Authentication](/docs/authentication).

## What SDKs are available?

FlareBase includes JavaScript and TypeScript SDKs for Web, Node.js, and React Native. Install the pinned Git dependency once and import the appropriate entry point. See the [SDK Overview](/docs/sdks).

## How do access rules work?

FlareBase uses **deny-by-default** access control. Every table, storage bucket, and room requires an explicit access policy:

```typescript
access: {
  read(auth, row) { return true },                         // Public read
  insert(auth) { return auth !== null },                    // Authenticated only
  update(auth, row) { return auth?.id === row.authorId },   // Owner only
  delete(auth) { return auth?.role === 'admin' },           // Admin only
}
```

Access rules are TypeScript functions bundled into the runtime. No `eval()`. Admin SDK requests with a Service Key bypass them. See [Access Rules](/docs/server/access-rules).

## Can multiple users share data?

Yes. Keep shared and private records in configured tables. Use owner or
workspace fields and enforce read/write rules for each scope. See
[Data Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation).

## Does FlareBase support full-text search?

Yes. FlareBase uses SQLite's **FTS5** with a trigram tokenizer. This means:

- Works with **all languages** including CJK (Chinese, Japanese, Korean)
- Substring matching (no need for exact word boundaries)
- Configured per table in `flarebase.config.ts`

```typescript
posts: {
  schema: { title: 'string', body: 'text' },
  fts: ['title', 'body'],   // Enable FTS on these columns
}
```

## How do database subscriptions and rooms work?

FlareBase provides two real-time systems:

- **Database Subscriptions** — `onSnapshot()` on supported table queries. After a successful commit, the Worker sends a change notification to the Live Durable Object. Reconnecting clients re-read authorized records instead of relying on event replay. See [Database Subscriptions](/docs/database/subscriptions).
- **Room** — server-authoritative state channel with built-in members (presence) and signals (pub/sub). See [Room](/docs/room).

|                  | Database Subscriptions                   | Room                                                              |
| ---------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| State management | Client-driven (DB writes trigger events) | Server-authoritative (clients send actions, server mutates state) |
| Use case         | Live feeds, dashboards                   | Games, collaboration, coordination, chat                          |
| Idle cost        | $0 (Hibernation API)                     | $0 (Hibernation API)                                              |

## How do backups work?

FlareBase does not include a backup or restore command. See [Deployment data recovery](/docs/guides/backup-restore) for operator responsibilities.

## Is there a free tier?

On **Cloudflare Edge**: Yes — you can start on the Cloudflare Free plan. Core FlareBase services use Workers, Durable Objects, D1, and KV. R2 also has free usage, but Cloudflare requires a separate R2 subscription / billing activation before first use.

<div className="docs-badge-row">
  <span className="docs-badge docs-badge--free">Free Plan</span>
  <span className="docs-badge docs-badge--setup">R2 Billing Setup</span>
</div>

| Resource | Free Plan | Paid Plan ($5/mo) |
|----------|-----------|-------------------|
| Workers requests | 100K / day | 10M / month |
| DO requests | 100K / day | 1M / month (+ overage) |
| DO SQLite storage | 5 GB total | 5 GB-month (+ overage) |
| D1 reads | 5M / day | 25B / month |
| R2 storage | 10 GB | 10 GB (+ overage) |
| KV reads | 100K / day | 10M / month (+ overage) |

Most FlareBase features work on the Free plan. In practice, the paid plan is mainly about higher included usage rather than unlocking a separate core feature set.

For higher limits, the Workers Paid plan ($5/mo) is **account-level** — one subscription covers all your Workers, D1, DO, R2, and KV across unlimited projects.

On **Docker / Node.js**: Just the cost of your VPS (~$4–6/mo). No Cloudflare account needed.

## Where is my data stored?

- **Edge mode**: Cloudflare's global network. Durable Objects are automatically placed close to where they're most frequently accessed. R2 storage is globally distributed.
- **Docker / Node.js mode**: All data lives in a single `/data` directory on your server. Full data sovereignty — nothing leaves your machine.

## Does FlareBase support GDPR compliance?

The architecture makes GDPR significantly easier:

- **Data isolation**: Each user/tenant is a separate Durable Object. No single shared tenant database with scattered user data.
- **Right to deletion**: Delete the user's DO — all their data is gone. No need to hunt through every table with `DELETE WHERE user_id = ?`.
- **Data portability**: Applications must implement any required user-specific portability workflow.
- **Self-hosting**: Run on Docker in your preferred region for full data sovereignty.
