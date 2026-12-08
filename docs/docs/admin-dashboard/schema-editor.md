---
sidebar_position: 1
---

# Schema Inspection & Code-First Schemas

FlareBase follows a **code-first topology** model for database schemas and storage buckets:

- **Tables, columns, indexes, and full-text search (FTS5)** are defined in `flarebase.config.ts` and deployed via `flarebase dev` / `flarebase deploy`.
- **Admin Dashboard Schema tab** (`/admin/database/tables/[table]`) and **ERD** (`/admin/database/erd`) provide a clean read-only inspection view across every environment.

## Inspecting Schemas in the Dashboard

Open any table from **Database → Tables** and select the **Schema** tab to inspect:

- **Columns**: Field names, data types, auto-managed fields (`id`, `createdAt`, `updatedAt`), and column attributes (`required`, `unique`, `default`, `FK` foreign key references).
- **Indexes**: Single and composite index definitions and uniqueness flags.
- **FTS**: Fields indexed with SQLite FTS5 full-text search.

Plugin-managed tables display the owning plugin name alongside their read-only schema definition.

## Modifying Tables and Columns

To add, modify, rename, or remove tables, columns, indexes, or FTS fields:

1. Edit `database.tables` in `flarebase.config.ts` (see [Defining Tables](/docs/database/defining-tables)).
2. For breaking column changes or data backfills on existing D1 tables, add a table migration (see [Migrations](/docs/database/migrations/)).
3. Run `npm run flarebase -- dev` locally (the watcher reloads your schema automatically) or `npm run flarebase -- deploy` to roll out changes to Cloudflare.

## Runtime Settings vs Code-First Schemas

While table schemas and storage buckets are code-first (`flarebase.config.ts`), runtime authentication toggles, OAuth/mini-program credentials, email templates, and integration settings (Email, Push FCM, SMS, CAPTCHA) are editable directly in the Dashboard and via `flarebase settings` across all environments without redeploying.
