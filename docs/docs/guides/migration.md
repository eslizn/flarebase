---
sidebar_position: 4
---

# Migration Guide

## From FlareBase 0.5 to Lean Core 1.0

**Start a new deployment, not an in-place upgrade.** FlareBase 1.0 does not
adopt 0.5 Cloudflare resources or Docker volumes, and there is no framework
command to convert them. Keep the old deployment available until you have
verified the new one and planned the cutover.

| Area | Change for 1.0 |
|---|---|
| Database | Declare app tables in `database.tables`. Auth, control data, and business tables share one primary D1 binding per deployment. |
| Client and Admin SDKs | Replace database namespace/instance selectors with `client.table('posts')` or `admin.table('posts')`. HTTP table endpoints use `/api/db/tables/posts`. |
| Query and write APIs | Use typed filters, declared references for expansion, and single-table atomic batches. The public raw SQL and cross-table transaction APIs are gone. Upsert is for trusted server code or a Service Key with write scope on the target table. Record IDs `count` and `search` are reserved; explicit IDs also cannot contain a colon. |
| Realtime | Resubscribe with flat channels such as `dblive:posts` or `dblive:posts:post-42`. Re-query after a disconnect; missed events are not replayed. Use `client.room(roomId)` for rooms. |
| Plugins | Use declared names for tables and HTTP functions. Resolve duplicate names before deployment; plugins no longer get automatic prefixes or plugin-specific migrations. |
| Runtime configuration | Start from the single `.env.example` and pass a private file with `--env-file`, or inject variables through the documented launcher or platform. The CLI does not discover development or release files by name. |
| Auth and recovery | Bootstrap a new admin and issue fresh deployment credentials. Do not copy old signing keys, admin sessions, or Service Keys into the new instance. |

### Cutover Checklist

1. Create the new project with the [Quickstart](/docs/getting-started/quickstart).
   Let the Cloudflare deployment create its own managed resources, or use a
   separate empty named volume for Docker. Do not point `deploy` or `destroy`
   at the old deployment's resources.
2. Port schemas, access rules, and functions. If records used to be physically
   separated by workspace, model their ownership and enforce it on **both
   reads and writes**. Use separate deployments if you need physical
   isolation. See [Data Isolation](/docs/why-flarebase/data-isolation).
3. If you need to transfer selected business records, extract and transform
   them outside FlareBase and import through a trusted server or the
   dashboard. Review IDs, references, and access rules before going live.
   A seed or record import is not a restore of auth, storage, or control data.
4. Validate the application in Miniflare with the intended access policy.
   Check reads, writes, and subscriptions with both permitted and denied
   callers. Update OAuth callback registrations for the new origin and
   verify the sign-in flow before switching traffic.
5. Plan your own snapshots and rollback window. See
   [Deployment Data Recovery](/docs/guides/backup-restore).

## From Firebase or Supabase

Treat this as a new deployment and migrate application data deliberately.
Provider exports and SQL schemas are not directly importable as FlareBase
configuration.

| Starting point | FlareBase equivalent |
|---|---|
| Firestore document collections | Configured business tables and typed fields |
| PostgreSQL tables and relations | D1-compatible tables, indexes, and declared references |
| Firestore rules or PostgreSQL RLS | TypeScript [table access rules](/docs/database/access-rules) |
| Document or row change subscriptions | `client.table('posts').onSnapshot(...)` |
| Cloud or Edge Functions | [App Functions](/docs/functions) |

Export and normalize business records separately, then load them with
`admin.table('posts').insertMany(records)` from a trusted backend or use the
dashboard's record import. Test the import against a small sample first.
Design the user-account transition separately from business data; transfer
neither provider tokens nor passwords as table records.
