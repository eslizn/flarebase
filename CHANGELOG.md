# Changelog

## FlareBase 1.0.0 (unreleased)

### Breaking changes

- Each deployment uses a single D1 binding (`DB`) for auth, control state, and business tables without an explicit storage type. Replace namespace/provider configuration with `database.tables` and SDK `db(...).table(...)` calls with `table(...)`.
- Cloudflare resources and Docker data volumes must belong to a fresh 1.0 deployment. Existing 0.5 resources and volumes are not adopted or migrated. Issue new Service Keys separately for each deployment.
- CLI and self-host launchers no longer discover project env files by name. Copy the single `.env.example` to a private file and select it with `--env-file`, or inject runtime variables through the supported launcher or platform. The example is not a runtime input.
- Framework-level backup/export, old provider migration, and raw database SQL/transaction APIs are removed. Table-level schema migrations and seed/import remain.
- Database record IDs `count` and `search` are reserved. Upsert requires a trusted server path or a Service Key with write scope for that table. Database subscriptions use flat table and record channels; reconnecting does not replay missed events.
- Rooms use one `room` configuration and `client.room(roomId)`. Plugin tables and HTTP functions share the application catalog without automatic plugin prefixes.
- Push uses FCM only. KV HTTP operations require matching namespace scopes; there is no public HTTP route for internal OAuth state.

### Database

- Opt in to a SQLite-backed Durable Object per business table with `storage: 'do'`. D1 and DO tables share the same table API, SDK, access rules, and management interface in one deployment. Table renames, backend changes, and cross-store SQL are not supported for DO tables.

### Delivery

- One prebuilt Git package includes the SDKs, CLI, dashboard, internal ports and adapters, and the `flarebase/platforms/cloudflare` preset. Wrangler is an optional peer for SDK consumers; Cloudflare development and deploy projects install it explicitly.

### Admin Dashboard

- Local configuration edits go through the same dev origin. OAuth settings can be saved only to the private file selected at startup; other instances show their effective settings without exposing credentials.
- The dashboard layout adapts to the available width. Project Info reports the instance's local editing capability and access policy instead of inferring a deployment stage.

## FlareBase 0.5.0

- Import the EdgeBase 0.5.0 framework and dashboard under the FlareBase name.
- Distribute the framework and JS/TS SDKs through prebuilt Git tags.
- Run development, deployment, self-hosting, and maintenance through project scripts.

The upstream history is available in the [EdgeBase v0.5.0 release](https://github.com/edge-base/edgebase/releases/tag/v0.5.0).
