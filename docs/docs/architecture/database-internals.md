---
sidebar_position: 3
---

# Database Internals

Each Cloudflare deployment has one primary D1 binding, `DB`. The API uses
`database.tables` as its business table catalog, including validated plugin
table declarations. It does not discover public tables by enumerating the
physical database. Authentication, scheduling, and other internal tables share
the binding but are managed by their own services and are not exposed through
the table API, even to administrators or Service Keys.

D1 is the default business-table store. A table with `storage: 'do'` is stored
in one named instance of the framework's SQLite-based `TableStorageDO`, not
replicated into D1. This is separate from the Room and realtime fan-out objects.

The Worker chooses a `DatabasePort` for the configured table. The D1 adapter
and the private DO storage adapter handle schema, candidate queries, response
cursors, and atomic writes. The Worker still applies row authorization,
projection, and authorized totals. Cross-store SQL operations are not supported.

## Schema Initialization and Migrations

The Worker initializes configured tables on demand. New tables are created with
the final configured schema, indexes, and full-text search configuration. A
new table records the latest migration version rather than replaying SQL
written for older versions.

For existing tables, compatible column additions, pending migration statements
in version order, final constraints, and migration metadata are committed in
one D1 batch or one object-local SQLite transaction per table. A failed
migration leaves the data, the schema changes in the transaction, and the
migration version unchanged. Fix the failure before retrying.
Deleting a table from the catalog stops the table API from serving it; it does
not automatically drop the physical table.

Business schema metadata lives in `_meta` in the table’s physical database. Authentication initializes its
own tables and tracks that initialization separately in `_auth_meta`, including
for projects with no business tables. Configure columns before writing them;
the table API does not add columns based on incoming records.

### Build-Time Destructive Change Detection

`flarebase deploy` and `deploy --dry-run` compare the primary table catalog
with `flarebase-schema.lock.json`. Both reject destructive changes without a
covering migration, regardless of release mode. This check does not prove that
the migration SQL preserves data. See [Migrations](/docs/database/migrations).

Only `flarebase dev --reset-local-db` can reset an owned local D1 slot. It
archives that state for recovery and never touches Cloudflare.

## Transaction Model

| Operation | Guarantee |
| --- | --- |
| Single update or delete | The write requires the stored row to match the snapshot used for authorization. A concurrent change causes a conflict instead of applying an outdated decision. |
| Mixed batch | Up to 100 inserts, updates, and deletes on one table commit together or roll back together. No implicit split. |
| Batch by filter | Rows that fail authorization are skipped without disclosing them. If more than 100 authorized rows match, the request fails before writing. Otherwise the authorized mutations commit together. |
| Upsert | Reserved for trusted server code or a Service Key with table write permission. A conflict does not silently retry the operation as a different write. |

Hooks that run after a write and realtime events are dispatched after commit.
A failed batch does not publish a table change. The live stream does not replay
missed commits; re-read authorized data when reconnecting.

## Record IDs and Automatic Fields

FlareBase uses UUID v7 for generated record IDs. A client may supply its own
non-empty string ID, for example for an offline-created record. IDs may not
contain a colon; `count` and `search` are reserved for fixed table routes.

`createdAt` and `updatedAt` are server-managed ISO 8601 timestamps unless
disabled in the table schema. For field types, defaults, and indexes, see
[Defining Tables](/docs/database/defining-tables).

## Full-Text Search

Configured search uses SQLite FTS5 with the trigram tokenizer and triggers that
keep the index in sync with the base table. Initialization checks the
virtual table and trigger definitions, not just their names. It repairs
missing or drifted managed artifacts from the base table; conflicting objects
it cannot identify as managed are left intact and reported as errors.

```typescript
const results = await client.table('posts').search('query text').limit(20).getList();
```

Long literal search terms use the FTS index when configured; short terms use
substring matching. A damaged managed index does not silently become a
base-table scan. Results are authorized before projection or counting, and
related rows are authorized separately when expanded.

## Next Steps

- [Data Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation) — design tenant boundaries within the shared database.
- [Access Rules](/docs/database/access-rules) — configure authorization for application tables.
- [Database Limits](/docs/database/limits) — plan around the limits of the primary database.
