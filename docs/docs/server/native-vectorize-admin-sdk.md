---
slug: /server/native-resources/vectorize/admin-sdk
sidebar_position: 16
---


# Vectorize Admin SDK

Use the Admin SDK when your backend needs to insert, update, search, or delete vectors in a declared Vectorize index.

Vectorize mutations are asynchronous. After `insert`, `upsert`, or `delete`, allow a few seconds before expecting queries to reflect the change. Metadata filtering beyond `namespace` also requires metadata indexes on the Cloudflare side.

## Available Methods

| Method | Purpose |
|---|---|
| `upsert(vectors)` | Insert new vectors or replace existing IDs |
| `insert(vectors)` | Insert only new vector IDs |
| `search(vector, options?)` | Search by raw vector values |
| `queryById(vectorId, options?)` | Search using an existing vector ID |
| `getByIds(ids)` | Fetch vectors by ID |
| `delete(ids)` | Remove vectors by ID |
| `describe()` | Read index metadata such as dimensions and metric |

## Example

```typescript
import { createAdminClient } from '@eslizn/flarebase/admin';

const admin = createAdminClient('https://your-app.example.com', {
  serviceKey: process.env.FLAREBASE_SERVICE_KEY!,
});

await admin.vector('embeddings').upsert([
  { id: 'doc-1', values: [0.1, 0.2], metadata: { title: 'Hello' } },
]);
const matches = await admin.vector('embeddings').search([0.1, 0.2], { topK: 10 });
```

## Delete Vectors

Delete support is available through the Admin SDK and removes vectors by ID.

```typescript
await admin.vector('embeddings').delete(['doc-1', 'doc-2']);
```

Like other Vectorize mutations, deletion is asynchronous and may take a few seconds to disappear from subsequent queries.
