---
sidebar_position: 1
---


# Client SDK

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Database operations from the client (browser, mobile, game engine). All operations go through [Access Rules](/docs/database/access-rules).

:::info Access Rules and Triggers
- **[Access Rules](/docs/database/access-rules)** — Control who can read, write, and delete your data
- **[Database Triggers](/docs/database/triggers)** — Run server-side code automatically on data changes
:::

## Setup

```typescript
import { createClient } from '@eslizn/flarebase/web';

const client = createClient('https://my-app.flarebase.example');
```

Use `client.table(name)` to access a table configured in `database.tables`.

### TypeScript Generics

Define an interface for your table and pass it as a type parameter to `table<T>()`. All operations will be fully typed:

```typescript
interface Post {
  id: string;
  title: string;
  content: string;
  status: 'draft' | 'published' | 'archived';
  views: number;
  createdAt: string;
  updatedAt: string;
}

const posts = client.table<Post>('posts');

// All return types are now typed as Post
const post = await posts.getOne('post-id');         // Post
const result = await posts.getList();               // ListResult<Post>
const first = await posts.getFirst();               // Post | null

// Insert/update data is typed as Partial<Post>
await posts.insert({ title: 'Hello', content: '...', status: 'draft' });
await posts.update('post-id', { status: 'published' });

// Filters and query builder are also typed
const published = await posts
  .where('status', '==', 'published')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();  // ListResult<Post>
```

---

## Error Handling

All SDK methods **throw on failure** — there is no `{ data, error }` return pattern.

### Error Structure

| Property | Type | Description |
|----------|------|-------------|
| `status` | `number` | HTTP status code |
| `message` | `string` | Human-readable error message |
| `data` | `Record<string, { code, message }>` | Per-field validation errors (optional) |

### Common Error Codes

| Code | Name | When |
|------|------|------|
| 400 | Validation Error | Schema validation failed, batch limit exceeded |
| 401 | Unauthorized | Missing or expired auth token |
| 403 | Forbidden | Access Rules denied the operation |
| 404 | Not Found | Record or table doesn't exist |
| 429 | Rate Limited | Too many requests (see [Quotas](#quotas--limits)) |

```typescript
import { FlareBaseError } from '@eslizn/flarebase/core';

try {
  await client.table('posts').getOne('nonexistent');
} catch (error) {
  if (error instanceof FlareBaseError) {
    console.error(error.status);   // 404
    console.error(error.message);  // "Not found."
    console.error(error.data);     // undefined (or field errors for 400)
  }
}
```

---

## Insert

```typescript
const post = await client.table('posts').insert({
  title: 'Hello World',
  content: 'My first post.',
  status: 'published',
});
// post.id → "0192d3a4-..."  (UUID v7, auto-generated)
```

Inserting a duplicate ID fails. Explicit IDs cannot contain a colon or equal `count` or `search`.

The object passed to `insert()` is request data, not the stored row. FlareBase
may materialize storage-owned fields such as `id`, `createdAt`, and `updatedAt`
when the write commits. Treat the row returned by `insert()` (or each row
returned by `insertMany()`) as the canonical committed state; do not continue
from the input object when a later write depends on generated fields or a row
revision.

## Read

### Get a single record

```typescript
const post = await client.table('posts').getOne('record-id');
```

:::tip doc() Pattern
The Client SDK also supports the `doc()` pattern for single-record operations:

```js
const ref = client.table('posts').doc('record-id');
await ref.get();           // Same as getOne('record-id')
await ref.update({...});   // Same as update('record-id', {...})
await ref.delete();        // Same as delete('record-id')
ref.onSnapshot(callback);  // Database subscription for this document
```
:::

### Get First Match

Retrieve the first record matching query conditions. Returns `null` if no records match.

```typescript
const user = await client.table('users')
  .where('email', '==', 'june@example.com')
  .getFirst();
// user → T | null
```

> Internally calls `.limit(1).getList()` and returns the first item. No special server endpoint needed.

### List records

```typescript
const result = await client.table('posts')
  .orderBy('createdAt', 'desc')
  .limit(20)
  .getList();

// result.items → Post[]
// result.total → 150
// result.page → 1
```

## Update

```typescript
await client.table('posts').update('record-id', {
  title: 'Updated Title',
  status: 'published',
});
```

### Field Operators

```typescript
import { increment, deleteField } from '@eslizn/flarebase/core';

await client.table('posts').update('record-id', {
  views: increment(1),           // Atomic increment
  tempField: deleteField(),       // Set to NULL
});
```

## Delete

```typescript
await client.table('posts').delete('record-id');
```

---

## Queries

### Filtering

Use `where()` to filter records. Multiple `where()` calls are combined with **AND**. Available operators: `==`, `!=`, `>`, `<`, `>=`, `<=`, `contains`, `contains-any`, `in`, `not in` (or `not-in`).

:::tip OR Conditions
Use `.or()` to combine conditions with OR logic. Conditions inside `.or()` are joined with **OR**, while multiple `.where()` calls remain **AND**. A maximum of 5 conditions are allowed inside a single `.or()` group.

```typescript
// OR across different fields
const results = await client.table('posts')
  .or(q => q.where('status', '==', 'draft').where('authorId', '==', userId))
  .getList();

// AND + OR combined
const results = await client.table('posts')
  .where('createdAt', '>', '2025-01-01')
  .or(q => q.where('status', '==', 'draft').where('status', '==', 'archived'))
  .getList();
```

For same-field OR, the `in` operator is more efficient: `where('status', 'in', ['draft', 'review'])`.
:::

```typescript
// Simple filter
const published = await client.table('posts')
  .where('status', '==', 'published')
  .getList();

// Multiple filters (AND)
const myPosts = await client.table('posts')
  .where('authorId', '==', currentUser.id)
  .where('status', '==', 'published')
  .getList();

// Contains (partial text match)
const results = await client.table('posts')
  .where('title', 'contains', 'tutorial')
  .getList();

// In (match any of the values)
const featured = await client.table('posts')
  .where('status', 'in', ['published', 'featured'])
  .getList();
```

### Sorting

```typescript
// Single sort
const latest = await client.table('posts')
  .orderBy('createdAt', 'desc')
  .getList();

// Multi-sort
const sorted = await client.table('posts')
  .orderBy('status', 'asc')
  .orderBy('createdAt', 'desc')
  .getList();
```

### Pagination

#### Offset Pagination

```typescript
// Using offset
const page2 = await client.table('posts')
  .limit(20)
  .offset(20)
  .getList();

// Using page (alias for offset-based pagination)
const page3 = await client.table('posts')
  .page(3)
  .limit(20)
  .includeTotal(true)
  .getList();

// Response: { items: [...], total: 150, page: 3, perPage: 20 }
```

:::note
`page(n)` and `after(cursor)`/`before(cursor)` are mutually exclusive. You cannot use both in the same query.
:::

#### Cursor Pagination

For better performance with large datasets, use cursor pagination with UUID v7 keys:

```typescript
const firstPage = await client.table('posts')
  .limit(20)
  .getList();

// Next page using cursor (forward)
const nextPage = await client.table('posts')
  .limit(20)
  .after(firstPage.items[firstPage.items.length - 1].id)
  .getList();

// Previous page using cursor (backward)
const prevPage = await client.table('posts')
  .limit(20)
  .before(nextPage.items[0].id)
  .getList();

// Cursor response format:
// { items: [...], cursor: "last-item-id", hasMore: true }
```

#### Opting in to the total count

List and search requests skip the exact `COUNT` query by default and return `total: null`. Request an exact total only when needed with `.includeTotal(true)` or the `includeTotal=true` query parameter. Omission, `.includeTotal(false)`, `includeTotal=false`, and `includeTotal=0` all keep `total` as `null`; `hasMore` and `cursor` continue to drive pagination.

Without an exact count, a full page conservatively returns `hasMore: true`,
including the exact-final-page case. Continue once with the returned pagination
state; an empty or short next page terminates the drain without a table-wide
count.

```typescript
const counted = await client.table('posts')
  .limit(20)
  .includeTotal(true)
  .getList();

// GET /api/db/tables/posts?limit=20&includeTotal=true
// Response: { items: [...], total: 150, hasMore: true, cursor: "last-item-id" }
```

This behavior applies to D1 and DO business tables.

#### Bounding exact response bytes (JavaScript)

Long-running maintenance jobs can cap the exact serialized UTF-8 size of each list or search response with `.maxResponseBytes()`. The reported `returnedBytes` includes the complete JSON body, including the digits of `returnedBytes` itself, and never exceeds the requested cap.

```typescript
const baseQuery = client.table('posts')
  .select('id', 'title')
  .orderBy('id', 'asc')
  .limit(250)
  .includeTotal(false)
  .maxResponseBytes(256 * 1024);

let cursor: string | undefined;
do {
  const page = await (cursor ? baseQuery.after(cursor) : baseQuery).getList();

  for (const post of page.items) {
    await processPost(post);
  }

  // One source row could not fit even by itself. FlareBase returns an empty
  // page and advances the opaque cursor past that row, so the job cannot loop.
  if (page.oversizedItem) reportOversizedSourceRow();

  cursor = page.hasMore ? page.cursor ?? undefined : undefined;
} while (cursor);
```

Bounded list/search requests have a few deliberate constraints:

- The minimum cap is 512 bytes. Projections must include `id`, and ordering must be the stable `id` keyset order (`asc` for `.after()`, `desc` for `.before()`). `page()` and `offset()` are rejected.
- The returned cursor is provider-owned and opaque. Pass it back through `.after(page.cursor)` or `.before(page.cursor)`; the SDK sends it as `responseAfter` or `responseBefore` and resends `maxResponseBytes`.
- `cursorExpiresAt` reports a seven-day sliding expiry. Successfully resolving or reissuing a cursor extends that expiry.
- Access-rule filtering and `onEnrich` hooks run before byte measurement, so the cap applies to what the caller actually receives.
- If one row cannot fit, the response has `items: []`, `oversizedItem: true`, and a cursor positioned after that row. This guarantees forward progress without exposing a raw record ID in the cursor.

The option is strictly opt-in. Omitting `.maxResponseBytes()` preserves the existing response shape and read-only provider path; FlareBase lazily creates and writes its private cursor table only for bounded requests.

### Count

Get the count of records without fetching them:

```typescript
const total = await client.table('posts').count();
// total → 150

// With filter
const published = await client.table('posts')
  .where('status', '==', 'published')
  .count();
```

---

## Batch Operations

### insertMany

Insert multiple records in a single atomic transaction (all-or-nothing):

```typescript
const posts = await client.table('posts').insertMany([
  { title: 'Post 1', status: 'published' },
  { title: 'Post 2', status: 'draft' },
  { title: 'Post 3', status: 'published' },
]);
// All succeed or all fail (single transaction)
```

### updateMany

Update all records matching a filter condition:

```typescript
const result = await client.table('posts')
  .where('status', '==', 'draft')
  .updateMany({ status: 'archived' });
// result.totalProcessed → 42, result.totalSucceeded → 42
```

### deleteMany

Delete all records matching a filter condition:

```typescript
const result = await client.table('posts')
  .where('status', '==', 'archived')
  .deleteMany();
// result.totalProcessed → 15, result.totalSucceeded → 15
```

:::info Batch limits
The single-database REST routes (`/api/db/tables/{table}/batch` and
`/api/db/tables/{table}/batch-by-filter`) commit in one transaction, without
auto-chunking. A mixed batch accepts at most **100** changes. A filtered batch
rejects more than **100 authorized matches** with `400` and does not count or
return skipped rows. Both routes cap the JSON request body at **1 MiB** and
materialized changes plus row snapshots at **8 MiB**.
Atomicity is limited to one table; there is no public cross-table transaction API.
:::

---

## Subscriptions

Subscribe to changes in real time using `onSnapshot`:

### Table Subscription

```typescript
const unsubscribe = client.table('posts')
  .where('status', '==', 'published')
  .orderBy('createdAt', 'desc')
  .limit(20)
  .onSnapshot((snapshot) => {
    console.log('Current rows:', snapshot.items);
    console.log('Just added:', snapshot.changes.added);
  });

unsubscribe(); // Stop listening
```

### Table Snapshot Structure

| Property | Type | Description |
|----------|------|-------------|
| `items` | `T[]` | Current rows visible to the subscription |
| `changes.added` | `T[]` | Rows newly added to the current result |
| `changes.modified` | `T[]` | Rows updated but still visible |
| `changes.removed` | `T[]` | Rows removed or no longer matching |

### Error Handling

```typescript
const removeErrorHandler = client.databaseLive.onError((error) => {
  console.error(error.code, error.message);
  // Possible codes: AUTH_TIMEOUT, AUTH_FAILED, CHANNEL_ACCESS_DENIED, ...
});
```

### Reconnection

Auto-reconnect is enabled by default with exponential backoff (max 30s). After reconnection, all subscriptions are automatically restored.

For more details, see [Database Subscriptions](/docs/database/subscriptions) and [Server-Side Filters](/docs/database/server-side-filters).

---

## Full-Text Search

Search across text fields using FTS5. Requires `fts` to be enabled on the table in your config:

```typescript
// flarebase.config.ts
posts: {
  schema: { /* ... */ },
  fts: ['title', 'content'],  // Enable FTS on these fields
}
```

```typescript
const results = await client.table('posts')
  .search('typescript tutorial')
  .limit(20)
  .getList();

// results.items → ranked by relevance
// results.items[0].highlight → { title: "...<mark>TypeScript</mark> <mark>Tutorial</mark>..." }
```

`.search()` can be combined with `.where()`, `.orderBy()`, and `.limit()` like any other query. Uses trigram tokenizer for CJK language support.

For more details, see [Advanced — Full-Text Search](advanced#full-text-search).

---

## Quotas & Limits

### Rate Limits (per verified user, or per IP without standard user auth)

| Category | Limit |
|----------|-------|
| Database (CRUD) | 100 requests/min |
| Storage | 50 requests/min |
| Functions | 50 requests/min |
| Auth | 30 requests/min |
| Sign In | 10 requests/min |
| Sign Up | 10 requests/min |

When exceeded, the server returns `429 Too Many Requests`.

### Operation Limits

| Limit | Value |
|-------|-------|
| Batch size | 100 changes per request; no auto-chunking |
| OR conditions per query | 5 max |
| Default page size | 20 |
| Storage file list | 1,000 files max per request |
| Database subscription server filters | 5 conditions max |
| Presence state size | 1 KB max |
| WebSocket pending connections | 5 per IP |
