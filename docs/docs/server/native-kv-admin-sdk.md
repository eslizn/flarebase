---
slug: /server/native-resources/kv/admin-sdk
sidebar_position: 13
---


# KV Admin SDK

Use the Admin SDK when your backend or worker needs programmatic access to a declared KV namespace.

KV still keeps Cloudflare's eventual-consistency model and 1 write-per-second limit on the same key, so avoid using it for hot counters or transactional state.

## Available Methods

| Method | Purpose |
|---|---|
| `get(key)` | Read a value by key |
| `set(key, value, { ttl? })` | Write a value with optional TTL |
| `list({ prefix?, limit?, cursor? })` | List keys with pagination |
| `delete(key)` | Remove a key |

## Example

```typescript
import { createAdminClient } from '@eslizn/flarebase/admin';

const admin = createAdminClient('https://your-app.example.com', {
  serviceKey: process.env.FLAREBASE_SERVICE_KEY!,
});

await admin.kv('cache').set('user:123', 'cached-data', { ttl: 300 });
const value = await admin.kv('cache').get('user:123');
const keys = await admin.kv('cache').list({ prefix: 'user:' });
```

## Delete a Key

KV delete support is available in the Admin SDK. The method name is `delete` across SDKs.

```typescript
await admin.kv('cache').delete('user:123');
```

Use this for cache invalidation, one-time tokens, or cleanup jobs. Keep in mind that KV is eventually consistent, so other regions may briefly observe stale reads right after deletion.
