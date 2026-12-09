---
sidebar_position: 14
---

# Set Up the Primary Database

A FlareBase project has one primary D1 database, bound as `DB`. It stores auth,
control state and business tables by default. A table with `storage: 'do'`
uses an automatically provisioned SQLite Durable Object instead. You do not
create database blocks or choose a provider per namespace.

## Declare a table

```typescript
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  database: {
    tables: {
      posts: {
        schema: { title: { type: 'string', required: true } },
        access: { read: true },
      },
    },
  },
});
```

Start `flarebase dev` to use a project-owned local database. Table schemas are
defined in `flarebase.config.ts` and can be inspected read-only in the Admin
Dashboard (**Database → Tables → Schema** and **ERD**). See
[Defining Tables](./defining-tables.md) and [Migrations](./migrations.md).

## Deploy

`flarebase deploy` creates and records ownership of the primary D1 database
on first deployment. Later deployments reuse it only when ownership and
remote identity match. Do not supply a pre-created database ID; CLI-managed
deployments do not adopt existing or same-name resources.

The 1.0 layout does not migrate databases from older releases. A fresh project
uses fresh resources. Existing resources remain under your control; handle
backups and any manual data transfer separately.

## Isolate data

Separate deployments have separate databases. Within a deployment, use table
access rules and trusted ownership or membership checks to isolate records.
There are no per-user or per-workspace database instances. See
[Database Access Rules](./access-rules.md).
