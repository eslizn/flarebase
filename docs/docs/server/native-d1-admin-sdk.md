---
slug: /server/native-resources/d1/admin-sdk
sidebar_position: 10
---


# D1 Admin SDK

Use the Admin SDK when your backend needs to run SQL against a declared D1 database.

This wrapper exposes plain SQL execution. If you enable D1 read replication and need explicit Sessions API behavior, drop down to lower-level Workers D1 bindings in custom Worker code today.

## Available Methods

| Method | Purpose |
|---|---|
| `exec(sql, params?)` | Run a SQL statement and return result rows |

Some SDKs also expose `query(...)` as a convenience alias for `exec(...)`, but `exec(...)` is the cross-SDK baseline shown in this guide.

## Example

```typescript
import { createAdminClient } from 'flarebase/admin';

const admin = createAdminClient('https://your-app.example.com', {
  serviceKey: process.env.FLAREBASE_SERVICE_KEY!,
});

const rows = await admin.d1('analytics').exec(
  'SELECT event, COUNT(*) as cnt FROM events WHERE ts > ? GROUP BY event',
  ['2026-01-01']
);
```

## Delete Rows

D1 does not have a separate delete helper because this wrapper exposes plain SQL. Use `exec(...)` with standard `DELETE` statements when you need cleanup or retention jobs.

```typescript
await admin.d1('analytics').exec(
  'DELETE FROM events WHERE created_at < ?',
  ['2025-01-01']
);
```

The same `exec(...)` entrypoint also covers `INSERT`, `UPDATE`, and schema-management queries.
