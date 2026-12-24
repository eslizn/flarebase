# Changelog

## FlareBase 1.0.0 (unreleased)

### Breaking changes

- SSR clients no longer accept `serviceKey`. Remove it to use the cookie user's session, or move privileged calls to `createAdminClient` from `@eslizn/flarebase/admin` in trusted server code. Passing the old option now throws at construction.
- Each deployment uses a single D1 binding (`DB`) for auth, control state, and business tables without an explicit storage type. Replace namespace/provider configuration with `database.tables` and SDK `db(...).table(...)` calls with `table(...)`.
- The CLI manages deployment to Cloudflare Workers; standalone self-hosting uses a separate workerd Docker template in the business project. The `docker`, `pack`, and `build-app` commands, self-host configuration, and the `flarebase/platforms/cloudflare` export have been removed. Use `dev` for local development and `deploy --dry-run` to validate deployment inputs without publishing. Existing 0.5 Cloudflare resources are not adopted or migrated. Issue new Service Keys separately for each deployment.
- The CLI does not discover project env files by name. Copy the single `.env.example` to a private file and select it with `--env-file`, or inject runtime variables through Wrangler or Workers Secrets. The example is not a runtime input.
- Framework-level backup/export, old provider migration, and raw database SQL/transaction APIs are removed. Table-level schema migrations and seed/import remain.
- Database record IDs `count` and `search` are reserved. Upsert requires a trusted server path or a Service Key with write scope for that table. Database subscriptions use flat table and record channels; reconnecting does not replay missed events.
- Rooms use one `room` configuration and `client.room(roomId)`. Plugin tables and HTTP functions share the application catalog without automatic plugin prefixes.
- Push uses FCM only. KV HTTP operations require matching namespace scopes; there is no public HTTP route for internal OAuth state.
- Service Key constraints support expiry, environment, and source IP ranges only.
- Storage SDK `bucket.exists(key)` returns `false` only for HTTP 404. Other HTTP errors and network failures now reject. Handle those failures separately from a missing file.

### Authentication and HTTP

- Hosted builds no longer return or log email/SMS challenge credentials for debugging, even when `release` is omitted. CLI local-development fallbacks require a loopback request. Invalid imported password hashes are not stored.
- Password imports and logins no longer use hashes above 600,000 PBKDF2-SHA256 iterations or bcrypt cost 12. Existing users above these limits must reset their password; the work factor for newly generated hashes is unchanged.
- Default CORS preflights include PUT. Explicit method lists are unchanged. The JavaScript SDK preserves semantic identifiers for legacy authentication errors.

### Database

- Table list/search pagination accepts decimal integer parameters, not partially parsed strings. Ordinary REST cursor and offset response metadata are unchanged.
- Live range filters compare numbers only on the server, Web and React Native. Both `not in` and `not-in` are supported. Unsubscribing cancels pending snapshot delivery.
- Byte-bounded pages measure each row once during selection instead of repeatedly encoding every prefix; cursor and response formats are unchanged.

- Opt in to a SQLite-backed Durable Object per business table with `storage: 'do'`. D1 and DO tables share the same table API, SDK, access rules, and management interface in one deployment. Table renames, backend changes, and cross-store SQL are not supported for DO tables.

### Delivery

- New projects can opt into `init --fullstack` for sibling Web and API workspaces with one root development, build, and deploy workflow. Existing project layouts and deployment identities are not migrated.

- Cloud deploy and dry-run no longer warn solely because `release` is false or unspecified. This does not change runtime access rules.
- `logs --filter status:<value>` accepts Wrangler invocation outcomes (`ok`, `error`, `canceled`), not HTTP status codes.

- One published `@eslizn/flarebase` package on GitHub Packages includes the SDKs, CLI, and dashboard. Wrangler is an optional peer for SDK consumers; Cloudflare development and deploy projects install it explicitly.

### Admin Dashboard

- Temporary session refresh failures no longer trigger logout; an old request is not retried after switching sessions, even when signing in again as the same admin.
- Storage uploads, downloads and image previews use the same session-scoped 401 retry as JSON requests.

- Local configuration edits go through the same dev origin. OAuth settings can be saved only to the private file selected at startup; other instances show their effective settings without exposing credentials.
- The dashboard layout adapts to the available width. Project Info reports the instance's local editing capability and access policy instead of inferring a deployment stage.

## FlareBase 0.5.0

- Import the EdgeBase 0.5.0 framework and dashboard under the FlareBase name.
- Distribute the framework and JS/TS SDKs through prebuilt Git tags.
- Run development, deployment, and maintenance through project scripts.

The upstream history is available in the [EdgeBase v0.5.0 release](https://github.com/edge-base/edgebase/releases/tag/v0.5.0).
