---
sidebar_position: 1
---

# Schema Editor

The local Schema Editor modifies application tables under `database.tables` in `flarebase.config.ts`. Plugin tables appear in the catalog, but their definitions are read-only here; edit them in the plugin source.

:::warning Dev Mode Only
The schema editor is available only when running `npm run flarebase -- dev`. It is not available in production deployments. Production schema changes must be made directly in `flarebase.config.ts` and redeployed.
:::

## How It Works

The schema editor uses a **CLI sidecar** architecture. Since the Cloudflare Workers runtime (`workerd`) cannot access `node:fs` or AST manipulation libraries, the CLI process starts a separate HTTP server alongside `wrangler dev` to handle file system operations.

```
Dashboard UI ── POST /admin/api/data/dev-sidecar/schema/tables ──> local dev proxy ──> CLI Sidecar (loopback)
                                              │  ts-morph AST manipulation
                                              v
                                        flarebase.config.ts modified
                                              │  fs.watch detects change
                                              v
                                        wrangler auto-restarts
```

### Architecture Components

| Component | Location | Role |
|-----------|----------|------|
| **Config Editor** | `packages/cli/src/lib/config-editor.ts` | Uses `ts-morph` to modify `flarebase.config.ts` via AST manipulation. Preserves comments, formatting, and function code (rules, hooks). |
| **Sidecar Server** | `packages/cli/src/lib/dev-sidecar.ts` | Loopback-only HTTP server. Requires a valid Admin JWT and an active Worker session. |
| **Dev Info Endpoint** | `GET /admin/api/data/dev-info` | Returns `devMode` to enable editing and a diagnostic `sidecarPort`. The browser does not connect to that port. |

## Enabling the Schema Editor

The sidecar starts automatically when all of these conditions are met:

1. You are running `npm run flarebase -- dev`
2. The local admin signing secret is available (normal dev initialization generates it)
3. The sidecar port (default: `8788`, which is the main dev server port + 1) is available

The CLI passes `FLAREBASE_DEV_SIDECAR_PORT` via `wrangler --var` and injects a
compile-time local-dev marker, so a release-configured app can reach only the
CLI-owned loopback sidecar during `flarebase dev`. Do not set
`FLAREBASE_LOCAL_DEV_BUILD` in an env file, shell, secret, or Wrangler config;
those user-controlled forms are rejected.

## What You Can Do

The schema editor provides a visual interface for all schema operations:

### Tables

- **Add a new table** -- Adds a table definition to the project configuration
- **Edit a table** -- Modify table settings (FTS fields, index configuration)
- **Remove a table** -- Removes the table definition, not its stored data
- **Rename a table** -- Moves the local D1 table, its configured indexes, FTS data, and migration metadata. Rename of a table referenced by a configured foreign key requires a coordinated schema migration.

The Worker only accepts a short-lived signed rename command from the local sidecar. If writing the config fails after renaming the backing table, the sidecar requests a physical rollback. It does not expose arbitrary SQL.

### Fields

- **Add a field** -- Add a new column with type, default, constraints (required, unique, min, max, pattern)
- **Edit a field** -- Change field properties
- **Remove a field** -- Remove the field definition (this does not drop the physical column)

### Indexes

- **Add an index** -- Create single or composite indexes on table fields
- **Remove an index** -- Remove an existing index definition

### Full-Text Search

- **Enable FTS** -- Specify which fields to include in FTS5 search
- **Disable FTS** -- Remove FTS configuration from a table

## How Changes Are Applied

When you make a change in the schema editor:

1. The dashboard sends a configuration request to the main dev origin. The local dev proxy forwards it to the loopback CLI sidecar.
2. The sidecar uses `ts-morph` to parse `flarebase.config.ts` as an AST
3. The AST is navigated: `default export` -> `defineConfig()` -> `databases` -> `{dbKey}` -> `tables` -> `{tableName}` -> `schema`
4. The targeted node is modified while preserving all surrounding code (comments, rules, hooks)
5. The modified AST is written back to `flarebase.config.ts`
6. `fs.watch` detects the file change
7. `wrangler dev` auto-restarts with the new config
8. The Lazy Schema Init process applies the schema changes on the next request

Changes are reflected immediately -- there is no manual reload or restart needed.

## Sidecar Security

The sidecar server enforces security:

- **Admin JWT verification**: Every request to the sidecar is authenticated using the same Admin JWT (HS256) as the main Admin Dashboard. The sidecar uses the same explicit runtime variable source as the Worker.
- **Single browser origin**: The dashboard never contacts the sidecar directly. The local dev proxy forwards only approved configuration routes to the CLI-owned loopback port.
- **Dev mode only**: The sidecar is never started in production (`flarebase deploy`). It only runs during `flarebase dev`.

## Dev Info Discovery

The dashboard checks whether local configuration editing is available by calling:

```
GET /admin/api/data/dev-info
```

Response:

```json
{
  "devMode": true,
  "sidecarPort": 8788
}
```

When `devMode` is `false` (production), the schema editor UI is hidden. In local development, the dev proxy forwards approved schema, Auth Settings, and email template requests to the loopback sidecar, which verifies the active administrator session through the Worker. For a forwarded preview, only the Worker port needs to be forwarded.

## Limitations

- **Dev mode only** -- Not available in production. Schema changes in production require editing `flarebase.config.ts` and redeploying with `npm run flarebase -- deploy`.
- **Single developer** -- The sidecar runs on the local machine. Concurrent edits from multiple developers on the same dev server are not supported.
- **AST preservation** -- While `ts-morph` preserves comments and formatting, extremely complex TypeScript expressions in the config file may occasionally require manual review after editing.
- **No destructive migration generation** -- The schema editor modifies the config file but does not auto-generate migration entries. If you rename or delete a column via the editor, you will need to manually add a migration entry in the `migrations` array. The CLI will prompt you about destructive changes on the next `dev` restart.
