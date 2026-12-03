---
sidebar_position: 2
---

# Data Modeling Guide

Define the business schema under `database.tables`. Each deployment has one primary database, shared by its tables, authentication, and control state. Model tenancy with columns and access rules rather than with a database per user or workspace.

## Start With Ownership

| Owner | Example columns | Typical rule |
| --- | --- | --- |
| User | `ownerId` | Only the authenticated owner can read or change the row |
| Workspace | `workspaceId`, `createdBy` | Members may read; their role determines permitted writes |
| Application | `publishedAt`, `authorId` | Public may read published rows; trusted publishers write them |

For a private table, use the [ownership example](/docs/why-flarebase/data-isolation#scope-reads-and-writes-to-the-same-owner). On insert, derive the owner from the signed-in user or verify the destination workspace against trusted membership. On update, preserve ownership unless an explicitly authorized operation transfers the record.

## Index the Queries You Run

Define fields and indexes together. For example, if a table has an `ownerId` column and its most frequent query selects an owner's recent records, consider:

```typescript
indexes: [{ fields: ['ownerId', 'createdAt'] }],
```

A client can use `.where('ownerId', '==', userId)` to narrow a request. That filter is not the security boundary: a caller can omit or change it. Use table access rules to enforce permissions regardless of the filter. Exercise both authorized and unauthorized cases for direct reads, lists, counts, search, and related records.

Use a separate table when data needs a different access rule or grows independently. Store files in [Storage](/docs/storage), with metadata or a storage key in the database. Tenants in one deployment share capacity; use separate deployments when independent databases or failure domains are required.

## See Also

- [Defining Tables](/docs/database/defining-tables)
- [Access Rules](/docs/database/access-rules)
- [Database Limits](/docs/database/limits)
