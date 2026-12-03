# Changelog

## FlareBase 1.0.0

### Breaking changes

- Each deployment uses a single D1 binding (`DB`) for auth, control state, and business tables. Replace namespace/provider configuration with `database.tables` and SDK `db(...).table(...)` calls with `table(...)`.
- Cloudflare resources and Docker data volumes must belong to a fresh 1.0 deployment. 0.5 resources, Docker volumes, and Service Keys are not adopted or migrated. Issue new keys separately for development and production.
- Framework-level backup/export, old provider migration, and raw database SQL/transaction APIs are removed. Table-level schema migrations and seed/import remain.

- Table IDs `count` and `search` are reserved. Upsert requires a trusted server path or a Service Key with write scope for that table.
- Push uses FCM only. KV HTTP operations require matching namespace scopes; there is no public HTTP route for internal OAuth state.

### Delivery

- One prebuilt Git package includes the SDKs, CLI, dashboard, internal ports and adapters, and the `flarebase/platforms/cloudflare` preset. Wrangler is an optional peer for SDK consumers; Cloudflare development and deploy projects install it explicitly.

## FlareBase 0.5.0

- Import the EdgeBase 0.5.0 framework and dashboard under the FlareBase name.
- Distribute the framework and JS/TS SDKs through prebuilt Git tags.
- Run development, deployment, self-hosting, and maintenance through project scripts.

The upstream history is available in the [EdgeBase v0.5.0 release](https://github.com/edge-base/edgebase/releases/tag/v0.5.0).
