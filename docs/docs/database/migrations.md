---
sidebar_position: 4
---

# Migrations

Each project has one primary D1 database and can opt individual tables into
Durable Object storage. Define each table’s ordered SQLite migrations in
`database.tables.<table>.migrations`. There is no database namespace,
additional D1 configuration, or PostgreSQL migration field.

## Automatic schema setup

The Worker checks the configured schema on its first database use. It creates
new tables, adds compatible columns, and reconciles configured indexes and FTS5
artifacts. A newly created table gets the final schema directly and records the
latest configured version without replaying old migrations.

Changing a configured index on the same fields from ordinary to unique rebuilds
the framework-generated index transactionally. If duplicate keys already exist,
the upgrade fails and preserves the old index and rows.

Adding `field.unique` to an existing column creates a managed unique index.
Duplicate non-null values cause initialization to fail; no rows are silently
deduplicated. Removing the option drops only the index owned by that field.
An inline SQLite `UNIQUE` constraint requires an explicit rebuild to remove.

## Explicit migrations

Renames, drops, and type changes require migration SQL. The `schema` field
describes the desired final state:

```typescript
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string', required: true },
          displayName: { type: 'string' },
        },
        migrations: [
          {
            version: 2,
            description: 'Rename username to displayName',
            up: 'ALTER TABLE posts RENAME COLUMN username TO displayName',
          },
          {
            version: 3,
            description: 'Remove the obsolete field',
            up: 'ALTER TABLE posts DROP COLUMN legacyField',
          },
        ],
      },
    },
  },
});
```

- Use one SQLite statement per `up` and increasing version numbers. Version 1
  is the initial schema for an existing table without migration metadata; the
  first explicit migration for that table is version 2.
- For an existing table, pending SQL runs in version order. Compatible column
  additions (except columns supplied by pending ADD or RENAME COLUMN statements),
  migration SQL, final constraints, and schema/version metadata
  commit in one D1 batch or one DO SQLite transaction per table.
- If a migration fails, none of those writes are committed for the table. The
  next database initialization attempt can retry it. Fix the migration or data
  issue before resuming operations.
- A table rename or removal is not automatically performed based on changes to
  the catalog. Plan data preservation explicitly; deployment does not issue a
  blanket database reset.

## Schema lock

The CLI compares the business-table catalog with
`flarebase-schema.lock.json` before deployment. D1-only projects use version 3;
mixed projects use version 4, which also records the storage for each table.
Changing a table’s backend is not a SQL migration and is rejected even if a
newer migration is present. The lock also detects removed tables, removed
columns, and changed column types. A newer migration
version only covers changes on that same still-configured table; the lock check
does not prove the SQL preserves data.

A dry run does not create or change the lock. A successful deployment writes the
new snapshot. Restore the last valid lock if it is malformed; old namespace
locks are not interpreted as a new deployment or migrated to version 3.

Deployment fails for an uncovered destructive change even when the app is not
configured for release. Use explicit migrations for deployed data. For
discardable development data, [reset the local D1 slot](/docs/cli/workflows#1-scaffold-and-run-locally);
that command archives local D1 without resetting DO tables or changing
Cloudflare or the schema lock. Use a new named `dev --isolated` slot for
experiments that change a local table’s storage identity.

## Generate a migration skeleton

```bash
npm run flarebase -- migration create rename-username --table posts
```

The name becomes the description. `--table` can infer the next version from the
current config. Review the generated SQL and add it to that table’s
`migrations` list.
