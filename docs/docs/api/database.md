---
sidebar_position: 2
---

# Database API

CRUD operations target tables declared in `database.tables` or contributed by plugins. This API uses the primary database:

```
/api/db/tables/{tableName}
```

There is no namespace or instance segment. The removed `instance` and `dbKey` query parameters return HTTP 400.

## Authentication

Database endpoints respect access rules defined in your FlareBase configuration. Depending on your rules, requests may require:

- **Bearer Token**: `Authorization: Bearer <accessToken>`
- **Service Key**: `X-FlareBase-Service-Key: <serviceKey>`
- **Public access**: No authentication (if rules allow)

---

## List Records

### `GET /api/db/tables/:name`

Retrieve a list of records from a table. Supports filtering, sorting, and two pagination modes.

| Query Parameter | Type   | Example                              | Description                                                     |
| --------------- | ------ | ------------------------------------ | --------------------------------------------------------------- |
| `filter`        | JSON   | `[["status","==","published"]]`      | Filter tuple array                                              |
| `sort`          | string | `createdAt:desc`                     | Sort order (`field:asc` or `field:desc`, comma-separated for multiple) |
| `limit`         | number | `20`                                 | Maximum number of records to return                             |
| `page`          | number | `2`                                  | Page number (offset-based pagination)                           |
| `perPage`       | number | `20`                                 | Number of records per page                                      |
| `offset`        | number | `20`                                 | Number of records to skip                                       |
| `after`         | string | `01J...`                             | Cursor pagination (forward)                                     |
| `before`        | string | `01J...`                             | Cursor pagination (backward)                                    |
| `orFilter`      | JSON   | `[["type","==","news"],["featured","==",true]]` | OR condition filter (maximum 5 conditions)                      |
| `fields`        | string | `id,title`                           | Comma-separated projection; bounded responses must include `id` |
| `expand`        | string | `categoryId,authorId`                | Expand up to five declared reference fields                     |
| `includeTotal`  | boolean/string | omitted                       | Set `true` to run the exact `COUNT`; omitted, `false`, or `0` returns `total: null` |
| `maxResponseBytes` | number | `262144`                          | Opt in to an exact serialized UTF-8 response cap (minimum 512)   |
| `responseAfter` | string | `~flarebase-response-cursor-v1...`    | Opaque forward cursor returned by a bounded request              |
| `responseBefore` | string | `~flarebase-response-cursor-v1...`   | Opaque backward cursor returned by a bounded request             |

`filter` and `orFilter` accept JSON arrays of `[field, operator, value]` tuples. Malformed JSON, invalid tuples, and more than five `orFilter` conditions return HTTP 400.

`limit`, `perPage`, `offset`, and `page` must be decimal integers (digits only); invalid input returns HTTP 400. Page numbering starts at 1. The other three parameters allow zero. The effective page size is capped at 1,000.

:::note Ordinary list and search requests
When the REST API receives a valid cursor together with a page or offset, the cursor determines which rows are read. The response still reports the supplied `page` (default 1) and effective `perPage`; they do not describe the position of the cursor. SDK query builders reject mixing these modes.
:::

:::warning Bounded responses
`maxResponseBytes` requires stable `id` keyset pagination, an `id` projection, and no `page`/`offset`. Resend the same cap with `responseAfter` or `responseBefore`; do not decode or replace the provider-owned cursor. Its sliding expiry is returned as `cursorExpiresAt`.
:::

:::tip Offset-based pagination
An explicit `offset` determines the number of records to skip. The server does not compute a page number from it. Exact totals are opt-in: add `includeTotal=true` to receive a numeric `total`; otherwise `total` is `null`. For example, `?offset=20&limit=10&includeTotal=true` returns `page: 1`, `perPage: 10`, and the total count.
:::

```bash
curl --get "https://your-project.flarebase.example/api/db/tables/posts" \
  -H "Authorization: Bearer <accessToken>" \
  --data-urlencode 'filter=[["status","==","published"]]' \
  --data-urlencode 'sort=createdAt:desc' \
  --data-urlencode 'limit=20' \
  --data-urlencode 'includeTotal=true'
```

**Response** `200` (Offset mode -- default when using `page` or `offset`)

```json
{
  "items": [
    {
      "id": "01J...",
      "title": "Hello",
      "status": "published",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "total": 42,
  "page": 1,
  "perPage": 20,
  "hasMore": true,
  "cursor": null
}
```

**Response** `200` (Cursor mode -- when using `after` or `before`)

```json
{
  "items": [
    {
      "id": "01J...",
      "title": "Hello",
      "status": "published",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "total": null,
  "page": 1,
  "perPage": 20,
  "hasMore": true,
  "cursor": "01J..."
}
```

**Response** `200` (Bounded mode -- when using `maxResponseBytes`)

```json
{
  "items": [{ "id": "01J...", "title": "Hello" }],
  "total": null,
  "page": null,
  "perPage": 250,
  "hasMore": true,
  "cursor": "~flarebase-response-cursor-v1...",
  "cursorExpiresAt": "2026-07-23T00:00:00.000Z",
  "returnedBytes": 247
}
```

`returnedBytes` is the exact byte length of the serialized UTF-8 body, including that field. Access rules and enrichment hooks are applied before measurement. If one source row cannot fit by itself, FlareBase returns `items: []`, `oversizedItem: true`, and an opaque cursor after that row so the next request continues instead of looping. Without `maxResponseBytes`, the existing response shape and write-free read path are unchanged.

---

## Get Record

### `GET /api/db/tables/:name/:id`

Retrieve a single record by its ID.

| Path Parameter | Description |
| -------------- | ----------- |
| `name`         | Table name  |
| `id`           | Record ID   |

| Query Parameter | Type   | Description                                                        |
| --------------- | ------ | ------------------------------------------------------------------ |
| `fields`        | string | Comma-separated list of fields to return (e.g. `title,status`). Omit to return all fields. |
| `expand`        | string | Comma-separated reference fields to expand (e.g. `categoryId`). |

```bash
curl https://your-project.flarebase.example/api/db/tables/posts/01J... \
  -H "Authorization: Bearer <accessToken>"
```

With field selection:

```bash
curl "https://your-project.flarebase.example/api/db/tables/posts/01J...?fields=title,status" \
  -H "Authorization: Bearer <accessToken>"
```

**Response** `200`

```json
{
  "id": "01J...",
  "title": "Hello",
  "status": "published",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

---

## Relationship Expansion

Use `expand=categoryId,authorId` on a list, single-record read, or search. Each
name must be a declared reference field on the source table. Expansion replaces
that field's stored scalar value with the related record; without `expand`,
the field keeps its normal value. Reference targets must be configured business
tables or plugin tables. Auth and system tables are never expanded.

An expanded field is `null` if its reference is empty or the related record is
missing or unreadable. The related table's read rule applies independently;
requests using a Service Key need read scope for the related table too.
Expansion is one level deep and does not affect source filters, counts, or
pagination. If `fields` omits the reference field, it is not loaded or returned.
`maxResponseBytes` also counts expanded data. A request that exhausts the
related-read time budget returns `503`; reduce the page size or expand fewer fields.

---

## Insert Record

### `POST /api/db/tables/:name`

Insert a new record. If omitted, `id` is generated. An explicit ID must be a non-empty string without `:`. The IDs `count` and `search` are reserved for table operations; writing either returns HTTP 400.

| Path Parameter | Description |
| -------------- | ----------- |
| `name`         | Table name  |

```bash
curl -X POST https://your-project.flarebase.example/api/db/tables/posts \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Hello World",
    "status": "draft",
    "tags": ["intro", "tutorial"],
    "authorId": "01J..."
  }'
```

**Response** `201`

```json
{
  "id": "01J...",
  "title": "Hello World",
  "status": "draft",
  "tags": ["intro", "tutorial"],
  "authorId": "01J...",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```


### Trusted upsert

Use `POST /api/db/tables/:name?upsert=true` with a Service Key that has write
permission for the table. App Functions and other trusted server callbacks can
use the same operation through their table context. A regular client request is
denied even if its table rules allow inserts and updates.

The match key defaults to `id`. With no ID, a new record is inserted with a
generated ID. Use `conflictTarget` to match on a configured unique scalar field
instead; the request must supply its value. Updates keep the existing ID and
apply only supplied fields. The response is `{ item, action }`: `201` with
`action: "inserted"`, or `200` with `action: "updated"`. A concurrent change
or a uniqueness conflict returns `409`.

---

## Update Record

### `PATCH /api/db/tables/:name/:id`

Partially update a record. Supports special field operators for atomic operations.

| Path Parameter | Description |
| -------------- | ----------- |
| `name`         | Table name  |
| `id`           | Record ID   |

| Request Body                                 | Type   | Description                |
| -------------------------------------------- | ------ | -------------------------- |
| *(any field)*                                | any    | Fields to update           |
| `{field}: {"$op": "increment", "value": n}`  | object | Atomically increment a numeric field by `n` |
| `{field}: {"$op": "deleteField"}`            | object | Remove a field (set to NULL) |

```bash
curl -X PATCH https://your-project.flarebase.example/api/db/tables/posts/01J... \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Updated Title",
    "viewCount": { "$op": "increment", "value": 1 },
    "removedField": { "$op": "deleteField" }
  }'
```

**Response** `200`

```json
{
  "id": "01J...",
  "title": "Updated Title",
  "viewCount": 43,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T12:00:00.000Z"
}
```

---

## Delete Record

### `DELETE /api/db/tables/:name/:id`

Delete a single record by its ID.

| Path Parameter | Description |
| -------------- | ----------- |
| `name`         | Table name  |
| `id`           | Record ID   |

```bash
curl -X DELETE https://your-project.flarebase.example/api/db/tables/posts/01J... \
  -H "Authorization: Bearer <accessToken>"
```

**Response** `200`

```json
{ "ok": true }
```

---

## Count Records

### `GET /api/db/tables/:name/count`

Return the exact number of matching records the caller may read, without returning the records themselves. If the read-rule evaluation budget is exceeded, the API returns HTTP 503 rather than a partial count.

| Query Parameter | Type | Description                             |
| --------------- | ---- | --------------------------------------- |
| `filter`        | JSON | Filter tuple array (same format as list) |

```bash
curl --get "https://your-project.flarebase.example/api/db/tables/posts/count" \
  -H "Authorization: Bearer <accessToken>" \
  --data-urlencode 'filter=[["status","==","published"]]'
```

**Response** `200`

```json
{ "total": 42 }
```

---

## Full-Text Search

### `GET /api/db/tables/:name/search`

Search configured FTS fields when an FTS index is present. Without an FTS configuration, FlareBase searches the table's declared string and text fields by substring.

Use the required `search` query parameter for the search term. Search supports the list endpoint's filters, projection, relationship expansion, sorting, and pagination. Without an explicit sort, results are in ID order; the response does not include full-index relevance scores.

```bash
curl "https://your-project.flarebase.example/api/db/tables/posts/search?search=hello&limit=10" \
  -H "Authorization: Bearer <accessToken>"
```

**Response** `200` -- Same format as list endpoint

---

## Batch Operations

### `POST /api/db/tables/:name/batch`

Execute multiple insert, update, and delete operations in a single all-or-nothing transaction. Maximum 100 operations per request across inserts, updates, and deletes. IDs cannot repeat within the batch.

| Request Body | Type     | Description                         |
| ------------ | -------- | ----------------------------------- |
| `inserts`    | array    | Array of objects to insert          |
| `updates`    | array    | Array of objects with `id` and `data` to update |
| `deletes`    | array    | Array of record IDs to delete       |

A trusted request can add `?upsert=true` to this endpoint. Send only
`inserts` and optionally specify the same `conflictTarget` as for a single
upsert. Match values and record IDs cannot repeat within the batch. The
response is `{ results: [{ item, action }, ...] }` in input order. An error,
including a concurrent conflict, rolls back the whole batch.

**Example: Batch insert**

```bash
curl -X POST https://your-project.flarebase.example/api/db/tables/posts/batch \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{
    "inserts": [
      { "title": "Post 1", "status": "draft" },
      { "title": "Post 2", "status": "draft" }
    ]
  }'
```

**Example: Mixed batch**

```json
{
  "inserts": [
    { "title": "New Post" }
  ],
  "updates": [
    { "id": "01J...", "data": { "title": "Updated Post" } }
  ],
  "deletes": ["01Jabc...", "01Jdef..."]
}
```

**Response** `200`

```json
{
  "inserted": [
    { "id": "01J...", "title": "Post 1", "createdAt": "...", "updatedAt": "..." }
  ],
  "updated": [],
  "deleted": 0
}
```

---

## Batch by Filter

### `POST /api/db/tables/:name/batch-by-filter`

Update or delete matching records the caller is authorized to change. If more than 100 authorized records match, the entire request is rejected before any write.

| Request Body | Type   | Required | Description                                     |
| ------------ | ------ | -------- | ----------------------------------------------- |
| `action`     | string | Yes      | `"update"` or `"delete"`                        |
| `filter`     | array  |          | Filter tuple array                              |
| `orFilter`   | array  |          | OR condition filter (maximum 5 conditions)      |
| `update`     | object |          | Data to apply (required when action is `"update"`) |

**Example: Delete by filter**

```json
{
  "action": "delete",
  "filter": [["status", "==", "draft"]]
}
```

**Example: Update by filter**

```bash
curl -X POST https://your-project.flarebase.example/api/db/tables/posts/batch-by-filter \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{
    "action": "update",
    "filter": [["status", "==", "draft"]],
    "update": { "status": "archived" }
  }'
```

**Response** `200`

```json
{ "processed": 15, "succeeded": 15 }
```

---

## Filter Syntax

Filters use a tuple array format: `[field, operator, value]`.

| Operator | Description              | Example                            |
| -------- | ------------------------ | ---------------------------------- |
| `==`     | Equal                    | `["status", "==", "published"]`    |
| `!=`     | Not equal                | `["status", "!=", "draft"]`        |
| `>`      | Greater than             | `["price", ">", 100]`             |
| `>=`     | Greater than or equal    | `["price", ">=", 100]`            |
| `<`      | Less than                | `["price", "<", 50]`              |
| `<=`     | Less than or equal       | `["price", "<=", 50]`             |
| `contains` | Substring match (case-sensitive) | `["title", "contains", "hello"]` |
| `in`     | Value in array           | `["status", "in", ["a", "b"]]`    |
| `not in` | Value not in array       | `["status", "not in", ["x"]]`     |

Multiple filter tuples are combined with AND logic:

```json
[["status", "==", "published"], ["authorId", "==", "01J..."]]
```

Use `orFilter` for OR conditions (each condition is ORed):

```json
[["status", "==", "published"], ["featured", "==", true]]
```

---

## Error Format

All error responses follow this structure:

```json
{
  "code": 400,
  "message": "Validation failed.",
  "data": {
    "title": { "code": "required", "message": "Field is required." }
  }
}
```

| HTTP Status | Meaning                              |
| ----------- | ------------------------------------ |
| `400`       | Bad request / validation error       |
| `401`       | Authentication required              |
| `403`       | Access denied (access rule violation) |
| `404`       | Table or record not found            |
| `409`       | Conflict (e.g., duplicate ID)        |
| `429`       | Rate limit exceeded                  |
| `500`       | Internal server error                |
