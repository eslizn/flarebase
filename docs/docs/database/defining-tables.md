---
sidebar_position: 3
---

# Defining Tables

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

How to define tables, columns, types, and validation rules in your config.

## Use the primary table catalog

Declare tables under `database.tables` in `flarebase.config.ts`. Tables default
to the primary D1 database. Set `storage: 'do'` to put a table in its own
SQLite-backed Durable Object. The table name selects the object automatically;
the API and SDK do not take an instance key.

```typescript
database: {
  tables: {
    logs: {
      schema: { message: { type: 'text', required: true } },
    },
    markers: {
      storage: 'do',
      schema: { label: { type: 'string', required: true } },
    },
  },
}
```

A table with no `schema` has only the automatic fields. The primary table API
does not alter the schema when a record contains unrecognized fields; define a
column before storing data in it.

Use the same `client.table('markers')`, Admin SDK, table rules, and subscriptions
as for D1. One object serves the whole DO table, so use D1 if you don't need a
dedicated object. DO tables cannot be renamed or switched between storage
backends in place. Move data explicitly rather than changing `storage`.

## How Config Translates to SQL

```typescript
// Config
posts: {
  schema: {
    title: { type: 'string', required: true, max: 200 },
    content: { type: 'text' },
    views: { type: 'number', default: 0 },
    featured: { type: 'boolean', default: false },
  },
  indexes: [{ fields: ['views'] }],
  fts: ['title', 'content'],
}

// Generated DDL
// CREATE TABLE posts (
//   id TEXT PRIMARY KEY,
//   title TEXT NOT NULL,
//   content TEXT,
//   views REAL DEFAULT 0,
//   featured INTEGER DEFAULT 0,
//   createdAt TEXT,
//   updatedAt TEXT
// );
// CREATE INDEX idx_posts_views ON posts(views);
// CREATE VIRTUAL TABLE posts_fts USING fts5(title, content, content=posts, content_rowid=rowid);
```

## Type Mapping

| Schema Type | SQLite Type | JS Type | Validation |
|-------------|------------|---------|------------|
| `string` | `TEXT` | `string` | `min/max` = length, `pattern` = regex |
| `text` | `TEXT` | `string` | Same validation as string; conventionally used without length constraints |
| `number` | `REAL` | `number` | `min/max` = value range |
| `boolean` | `INTEGER` | `boolean` | 0/1 storage |
| `datetime` | `TEXT` | `string` | ISO 8601 format validated |
| `json` | `TEXT` | `object` | JSON.parse validation |

## Validation Constraints

### Full Schema Field Options

| Option | Type | Applies to | Description |
|--------|------|-----------|-------------|
| `required` | `boolean` | All | Field must be provided on insert |
| `default` | `unknown` | All | Default value if not provided |
| `unique` | `boolean` | All | UNIQUE constraint (required for upsert `conflictTarget`) |
| `min` | `number` | string: char count, number: value | Minimum (application-level validation only, not a SQLite CHECK constraint) |
| `max` | `number` | string: char count, number: value | Maximum (application-level validation only, not a SQLite CHECK constraint) |
| `pattern` | `string` | string | Regex pattern validation |
| `enum` | `string[]` | string | Allowed values list |
| `onUpdate` | `'now'` | datetime | Auto-set to current timestamp on every update |
| `check` | `string` | All | Raw SQLite CHECK expression |
| `references` | `string \| FkReference` | string | Foreign key reference (see [Foreign Keys](#foreign-keys)) |

### Example

```typescript
posts: {
  schema: {
    title:    { type: 'string', required: true, min: 1, max: 200 },
    slug:     { type: 'string', unique: true, pattern: '^[a-z0-9-]+$' },
    status:   { type: 'string', default: 'draft', enum: ['draft', 'published', 'archived'] },
    views:    { type: 'number', default: 0, min: 0 },
    rating:   { type: 'number', min: 1, max: 5 },
    authorId: { type: 'string', required: true, references: 'users' },
  },
}
```

### Validation Errors

When validation fails, the server returns `400` with per-field error details:

```json
{
  "code": 400,
  "message": "Validation failed.",
  "data": {
    "title": { "code": "REQUIRED", "message": "Field is required." },
    "slug": { "code": "PATTERN", "message": "Must match pattern: ^[a-z0-9-]+$" },
    "rating": { "code": "MAX", "message": "Must be at most 5." }
  }
}
```

## Foreign Keys

The `references` option creates a SQLite foreign key constraint for a target
business table in the primary catalog. Use the short string form or the full
object form with cascade options:

Physical reference fields automatically receive a non-unique single-column
index so child lookups and parent constraint checks do not scan the whole
table. FlareBase does not add a redundant index when the field is a primary key
or `unique`, or when an explicit index already starts with that field. A
composite index only covers the reference when the reference is its first
field.

### String Form (Simple)

```typescript
posts: {
  schema: {
    authorId: { type: 'string', required: true, references: 'users' },
  },
}
// Logical auth-user reference. Internal auth tables are not business FK targets.
```

For a business table, a bare table name uses `ON DELETE SET NULL` by default.
The `table(column)` syntax (for example, `references: 'posts(id)'`) defaults to
`ON DELETE CASCADE`. Use the object form below to set an explicit action.

### Object Form (With Cascade Options)

```typescript
comments: {
  schema: {
    postId: {
      type: 'string',
      required: true,
      references: {
        table: 'posts',
        column: 'id',            // defaults to 'id' if omitted
        onDelete: 'CASCADE',     // CASCADE | SET NULL | RESTRICT | NO ACTION
        onUpdate: 'CASCADE',     // CASCADE | SET NULL | RESTRICT | NO ACTION
      },
    },
  },
}
// → REFERENCES posts(id) ON DELETE CASCADE ON UPDATE CASCADE
```

:::note
Physical foreign keys stay within one SQLite database: a D1 table can reference another D1 table; a DO table can reference itself. Auth-user references do not generate physical constraints or automatic foreign-key indexes.
:::

## Auto Fields

Every table automatically includes three fields: `id`, `createdAt`, and `updatedAt`. You don't need to define them in your schema — they are injected by the server.

| Field | Type | Behavior |
|-------|------|----------|
| `id` | `string` (TEXT PRIMARY KEY) | UUID v7 auto-generated if not provided. Client-specified values are accepted (for offline-first scenarios). |
| `createdAt` | `datetime` (TEXT) | Set once on creation with server timestamp. Client values are ignored. |
| `updatedAt` | `datetime` (TEXT) | Updated to server timestamp on every write. |

### Disabling Auto Fields

Set an auto field to `false` to exclude it from the table:

```typescript
posts: {
  schema: {
    updatedAt: false,        // Disable updatedAt
    title: { type: 'string' },
  },
}
```

### Type Override is Not Allowed

Auto fields cannot have their type changed. The server generates these values with hardcoded logic (`generateId()` → UUID v7 string, `new Date().toISOString()` → datetime), so a type mismatch would cause runtime errors.

```typescript
// ✗ This will throw an error at config validation
posts: {
  schema: {
    id: { type: 'number', primaryKey: true }, // Error!
  },
}

// ✓ Use false to disable, or omit to use defaults
posts: {
  schema: {
    id: false,               // OK — disables the auto field
    title: { type: 'string' },
  },
}
```

## Migrations

D1 creates new tables and adds compatible columns during schema initialization.
Explicit SQLite migrations handle changes such as column renames and
constraint rebuilds. See [Migrations](./migrations.md) for examples, atomic
execution, and the deployment schema lock.
