---
sidebar_position: 2
---

# Data Isolation & Multi-tenancy

A FlareBase deployment has one primary database. Users and workspaces can
share a table without being authorized to read or change one another's rows.
This is **logical isolation**, enforced by application access rules. A
workspace ID does not create a database, allocate separate capacity, or grant
access.

## Scope Reads and Writes to the Same Owner

For user-owned records, store an owner ID and check it against the authenticated
user. The server sets the owner on insert and preserves it on update; a client
cannot choose ownership by sending an ID in the request body.

```typescript
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  release: true,
  database: {
    tables: {
      notes: {
        schema: {
          ownerId: { type: 'string' },
          text: { type: 'text', required: true },
        },
        indexes: [{ fields: ['ownerId'] }],
        access: {
          read: (auth, row) => auth !== null && auth.id === row.ownerId,
          insert: (auth) => auth !== null,
          update: (auth, row) => auth !== null && auth.id === row.ownerId,
          delete: (auth, row) => auth !== null && auth.id === row.ownerId,
        },
        handlers: {
          hooks: {
            beforeInsert(auth) {
              if (!auth) throw new Error('A signed-in owner is required.');
              return { ownerId: auth.id };
            },
            beforeUpdate(_auth, previous) {
              return { ownerId: previous.ownerId };
            },
          },
        },
      },
    },
  },
});
```

Use client filters to narrow a query, not to authorize it:

```typescript
const notes = await client.table('notes').where('ownerId', '==', userId).getList();
```

A caller can omit or change that filter. The read rule still applies to every
row returned by the client table API, including through search and counts.

## Model Workspace Membership Explicitly

For shared workspaces, use a workspace ID on each owned row and validate the
caller's role against trusted membership data. Apply that rule to reads,
updates, and deletes. An insert rule receives the caller, not the new row:
validate the destination workspace in the server-side insert hook or a trusted
function before any write. Likewise, do not let a normal update reassign a row
to another workspace. Model transfers as a separate, explicitly authorized
operation.

Include the workspace ID in indexes for frequently used tenant queries. Test
with at least two tenants: each member should be able to use permitted records
in their own workspace, and should not get other tenants' rows through direct
reads, lists, counts, search, or relation expansion.

## Keep Privileged Paths Separate

Do not put a Service Key in a client application. Trusted functions and scoped
Service Keys operate under their own authorization, so explicitly enforce
workspace membership in any function that performs privileged work on a
caller's behalf. Grant only the table scopes that an integration needs.

Because tenants share the deployment's database, they also share its capacity
and failure domain. If a project requires physically separate databases or
independent failure domains for tenants, give them separate FlareBase
deployments instead of relying on row-level rules for physical isolation.

- [Access Rules](/docs/database/access-rules)
- [Database Internals](/docs/architecture/database-internals)
- [Database Limits](/docs/database/limits)
