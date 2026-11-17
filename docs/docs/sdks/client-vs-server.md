---
sidebar_position: 3
---


# Admin SDK

Admin SDKs run on your **backend server** and authenticate with a **Service Key**. They bypass access rules and unlock server-only features like Admin Auth, Raw SQL, Broadcast, Functions, Analytics, and Cloudflare native resources.

Import the Admin SDK from `flarebase/admin` in Node.js.

For the repository verification commands, see [SDK Verification Matrix](/docs/sdks/verification-matrix).

## At a Glance

| | Client SDK | Admin SDK |
|--|-----------|------------|
| **Runs on** | Web and React Native | Backend server, Cloud function, CLI |
| **Auth method** | User token (JWT) | Service Key |
| **Access Rules** | Applied | **Bypassed** |
| **User auth (signUp/signIn)** | ✅ | — |
| **Admin auth (createUser/deleteUser)** | — | ✅ |
| **Database subscriptions** | ✅ | — |
| **Database broadcast (server send only)** | — | ✅ |
| **Raw SQL** | — | ✅ |
| **Push send / logs** | — | ✅ |
| **Functions / webhooks invoke** | — | ✅ |
| **Analytics / event queries** | — | ✅ |
| **KV / D1 / Vectorize** | — | ✅ |

:::warning
**Never expose the Service Key in client-side code.** It has full admin access to your backend, including user management and raw SQL execution.
:::

For installation instructions, see [SDK Overview](/docs/sdks).

Admin SDKs do **not** expose client WebSocket subscriptions. They can, however, publish server-side database broadcasts into subscription channels with Service Key authority.

---

## Admin-Only Features

These features require a **Service Key** and are only available in admin mode.

### Admin Auth

Manage users programmatically — create, update, delete, set custom claims.

```typescript
const user = await admin.auth.createUser({
  email: 'admin@example.com',
  password: 'securePassword',
  displayName: 'Admin',
  role: 'admin',
});

await admin.auth.setCustomClaims('user-id', { plan: 'pro' });
await admin.auth.revokeAllSessions('user-id');
```

### Raw SQL

Execute raw SQL queries against your database.

```typescript
const rows = await admin.sql('posts',
  'SELECT authorId, COUNT(*) as cnt FROM posts GROUP BY authorId ORDER BY cnt DESC LIMIT ?',
  [10]
);
```

### Server-Side Broadcast

Send broadcast messages from your server to all connected clients.

```typescript
await admin.broadcast('notifications', 'alert', {
  message: 'System maintenance in 5 minutes',
});
```

### Cloudflare Native Resources (KV / D1 / Vectorize)

Access user-defined Cloudflare KV, D1 databases, and Vectorize indexes directly from your server code. Resources must be declared in `flarebase.config.ts` — only allowlisted bindings are accessible.

```typescript
// KV — cache, session store, feature flags
await admin.kv('cache').set('key', 'value', { ttl: 300 });
const val = await admin.kv('cache').get('key');
await admin.kv('cache').delete('key');
const list = await admin.kv('cache').list({ prefix: 'user:' });

// D1 — analytics, logs, relational queries
const rows = await admin.d1('analytics').exec(
  'SELECT * FROM events WHERE type = ?',
  ['pageview']
);

// Vectorize — semantic search, RAG, recommendations
await admin.vector('embeddings').upsert([
  { id: 'doc-1', values: [0.1, 0.2, ...], metadata: { title: 'Hello' } },
]);
const results = await admin.vector('embeddings').search(
  [0.1, 0.2, ...],
  { topK: 10, filter: { type: 'article' } }
);
```

:::info Local Development
KV and D1 work in local and Docker environments via Miniflare emulation. Cloudflare does not provide a local Vectorize simulation; Wrangler can use remote bindings, while FlareBase falls back to stub responses when a Vectorize binding is unavailable.
:::

---

## Choosing the Right SDK

- Use `flarebase/web` in Web apps and `flarebase/react-native` in React Native apps.
- Use `flarebase/ssr` for server-side rendering with access rules and the current user's session.
- Use `flarebase/admin` for trusted API handlers, background jobs, and maintenance scripts that require a Service Key.

## Next Steps

- [**SDK Overview →**](/docs/sdks) — All SDKs with installation & feature matrix
- [**Admin Auth →**](../authentication/admin-users) — Server-side user management
- [**Access Rules →**](../server/access-rules) — How rules apply to client vs admin
