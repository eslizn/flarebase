---
sidebar_position: 10
---


# Advanced

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Full-text search, projections, and indexes.

## Full-Text Search

Search across configured fields with the provider's indexed search corpus. Enable
search indexing in your config:

```typescript
// flarebase.config.ts
database: {
  tables: {
    posts: {
      schema: { /* ... */ },
      fts: ['title', 'content'],
    },
  },
}
```

D1 uses FTS5 trigram indexes. Search terms with no token of at least three
Unicode characters use substring matching. Longer searches on configured
indexed fields fail if their index is unavailable, rather than scanning the
table. Results default to record ID order.

```typescript
const results = await admin.table('posts').search('typescript tutorial').getList();
// results.items → matching records
```

## Field Selection (Projection)

You can limit which fields are returned in query results using the `fields` query parameter in the REST API. This reduces payload size when you only need specific columns:

```
GET /api/db/tables/posts?fields=id,title,status
```

This returns only `id`, `title`, and `status` for each record instead of all fields.

You can combine `fields` with all other query parameters:

```
GET /api/db/tables/posts?fields=id,title&filter=[["status","==","published"]]&sort=createdAt:desc&limit=10
```

The JavaScript/TypeScript SDK exposes the same projection through `select()`
for list and search queries:

```typescript
interface Post {
  id: string;
  title: string;
  status: string;
  content: string;
}

const summaries = await client.table<Post>('posts')
  .select('id', 'title', 'status')
  .where('status', '==', 'published')
  .getList();
```

:::note Other SDKs
The other language SDKs currently return all fields from their high-level
table query builders. Use the REST `fields` parameter when projection is required there.
:::

## Indexes

### Defining Indexes

```typescript
posts: {
  schema: { /* ... */ },
  indexes: [
    { fields: ['status'] },                    // Single field
    { fields: ['authorId', 'createdAt'] },     // Composite
    { fields: ['slug'], unique: true },        // Unique index
  ],
}
```

### When to Add Indexes

- Fields frequently used in `where()` filters
- Fields used in `orderBy()` sorting
