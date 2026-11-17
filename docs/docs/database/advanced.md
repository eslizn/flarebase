---
sidebar_position: 10
---


# Advanced

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Upsert, Full-Text Search, Aggregation, and Indexes.

## Upsert

Insert a new record or update an existing one (by `id`):

```typescript
const result = await admin.db('app').table('settings').upsert({
  id: 'user-preferences',
  theme: 'dark',
  language: 'ko',
});
// result.action → "inserted" or "updated"
```

### Upsert by Unique Field

By default, upsert matches by `id`. Use `conflictTarget` to match by any unique field instead:

```typescript
const result = await admin.db('app').table('categories').upsert(
  { name: 'Tech', slug: 'tech', description: 'Technology posts' },
  { conflictTarget: 'slug' }
);
// If slug='tech' exists → update, otherwise → insert
// result.action → "inserted" or "updated"
```

:::note
The `conflictTarget` field must have a `unique: true` constraint in your schema. Non-unique fields will return a `400 Bad Request` error. Composite unique indexes are not supported in v1.
:::

## Full-Text Search

Search across configured fields with the provider's indexed search corpus. Enable
search indexing in your config:

```typescript
// flarebase.config.ts
databases: {
  app: {
    tables: {
      posts: {
        schema: { /* ... */ },
        fts: ['title', 'content'],  // Enable FTS on these fields
      },
    },
  },
}
```

SQLite-backed D1 and Durable Object databases use FTS5 trigram indexes. Search
terms whose effective tokens are shorter than three Unicode characters use a
substring compatibility path because the trigram tokenizer cannot match
them. Configured longer searches require a healthy provider-owned FTS artifact
set and fail closed rather than silently scanning the base table. PostgreSQL
uses a `pg_trgm` GIN index over one maintained text corpus, so the same
substring search does not scan each configured source column.

```typescript
const results = await admin.db('app').table('posts').search('typescript tutorial').getList();
// results.items → matching records
// SQLite FTS results can include:
// results.items[0].highlight → { title: "...<mark>TypeScript</mark> <mark>Tutorial</mark>..." }
```

## Field Selection (Projection)

You can limit which fields are returned in query results using the `fields` query parameter in the REST API. This reduces payload size when you only need specific columns:

```
GET /api/db/app/tables/posts?fields=id,title,status
```

This returns only `id`, `title`, and `status` for each record instead of all fields.

You can combine `fields` with all other query parameters:

```
GET /api/db/app/tables/posts?fields=id,title&filter=[["status","==","published"]]&sort=createdAt:desc&limit=10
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

const summaries = await client.db('app').table<Post>('posts')
  .select('id', 'title', 'status')
  .where('status', '==', 'published')
  .getList();
```

:::note Other SDKs
The other language SDKs currently return all fields from their high-level
table query builders. Use the REST `fields` parameter or raw SQL in
[App Functions](/docs/functions) when projection is required there.
:::

## Aggregation

FlareBase supports `count()` for record counting. For advanced aggregations (SUM, AVG, GROUP BY), use raw SQL in [App Functions](/docs/functions):

```typescript
// functions/analytics.ts
export default defineFunction({
  trigger: { type: 'http', path: '/api/functions/stats', method: 'GET' },
  handler: async (context) => {
    const stats = await context.admin.sql(
      'posts',
      'SELECT status, COUNT(*) as count FROM posts GROUP BY status',
      []
    );
    return Response.json(stats);
  },
});
```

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
- Fields used as `conflictTarget` in upsert (must be `unique`)
