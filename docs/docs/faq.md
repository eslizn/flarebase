---
sidebar_position: 100
sidebar_label: FAQ
---

# FAQ

## What drives the cost of a FlareBase deployment?

FlareBase does not add a per-user license fee. Cloudflare still charges for infrastructure. Model D1 operations and storage,
Worker requests, realtime traffic, and file storage separately. See the
[cost analysis](/docs/why-flarebase/cost-analysis) for worked scenarios rather
than treating them as a quote for your app.

## Why is FlareBase fast?

The Worker runs application logic close to callers and uses D1 for business
and identity records. End-to-end latency still depends on database placement,
query shapes, indexes, and authorization. Measure the workload on the target
deployment; local Miniflare measurements do not predict hosted latency.

## Am I locked into Cloudflare?

A Cloudflare account is required for production Workers, but not for local development with Wrangler and Miniflare. See [Deployment](/docs/getting-started/deployment) and [Deployment Data Recovery](/docs/guides/backup-restore).

## When should I use FlareBase instead of Firebase / Supabase / PocketBase?

FlareBase fits applications that want a D1-backed table API, TypeScript access
rules, realtime Rooms, and a native Workers backend. Choose a different stack if you require PostgreSQL extensions,
arbitrary SQL from application clients, or cross-table transactions exposed
through a public API.

## What limits write throughput?

Application writes share the primary D1 database with authentication and
operational data. They do not automatically scale into separate databases
per workspace. Test the mix of sign-ins, reads, writes, and batches your app
expects. See [Database Limits](/docs/database/limits).

## Can I migrate from Firebase or Supabase?

Yes, as a new deployment. The [Migration Guide](/docs/guides/migration) describes what to port and what must be handled outside FlareBase. There is no automatic provider migration.

## Is FlareBase open source?

Yes. FlareBase is MIT licensed. The server, the JavaScript and TypeScript SDKs, the CLI, and the admin dashboard are all open source.

## Is it production-ready?

FlareBase is under active development. Test the intended deployment, authorization rules, and recovery procedures with your workload. A merge to `master` is not itself a release. GitHub Packages `canary` updates after CI passes; `latest` is published separately.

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
by Cloudflare:

1. The primary D1 binding (`DB`) stores durable auth records such as users,
   sessions, OAuth accounts, and email tokens.
2. OAuth uses the `AUTH` Durable Object to coordinate one-time state and link
   continuations. It does not fall back to KV.
3. The Worker verifies bearer-token signatures and checks session authority
   against D1 where required. Ordinary password login does not use the OAuth
   coordinator.

FlareBase does not charge a per-MAU license fee, but Cloudflare infrastructure usage still applies. Auth methods include email/password, Magic
Link, Email OTP, Passkeys (WebAuthn), 14 OAuth providers, Phone/SMS, Anonymous,
and MFA/TOTP. See [Authentication](/docs/authentication).

## What SDKs are available?

FlareBase includes JavaScript and TypeScript SDKs for Web, Node.js, and React Native. Install `@eslizn/flarebase` once and import the appropriate entry point. See the [SDK Overview](/docs/sdks).

## How do access rules work?

With `release: true`, a missing table rule denies the corresponding client operation. Rules are configured per feature; the example below is a table policy:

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


## Where is my data stored?

- **Cloudflare Workers**: D1, R2, KV, and Durable Objects live in the Cloudflare account that owns the deployment. Durable Objects are placed near frequent access. R2 is distributed by Cloudflare.
- **Local development**: Miniflare keeps state on the machine running `npm run dev`. It is not the deployed database.
- **Self-host (experimental)**: The workerd container stores state on the Docker volume you mount. It does not share data with Cloudflare or Miniflare.

## Does FlareBase support GDPR compliance?

FlareBase does not certify compliance. The deployment owner remains responsible for lawful basis, retention, and user requests.

- **Where records live**: Business and auth records for one deployment share the primary D1 database. Durable Objects hold realtime state and opt-in table storage, not one database per user.
- **Deletion and export**: Application code must delete or export a person's rows, files, and sessions. Deleting a Durable Object does not erase that person's D1 records.
- **Separate deployments**: Use another deployment when a tenant needs an independent database and failure domain. See [Data Isolation](/docs/why-flarebase/data-isolation).
