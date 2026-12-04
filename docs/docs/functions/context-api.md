---
sidebar_position: 4
---

# Context API

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Every App Function receives a `context` object that provides access to all FlareBase services: database, authentication, storage, database subscriptions, and more.

## Which API Should I Use?

| I want to... | API | Section |
|---|---|---|
| Read/write table records (CRUD) | `admin.table(name)` | [admin.table()](#contextadmintablename) |
| Send a message to WebSocket clients | `admin.broadcast(channel, event, data)` | [admin.broadcast()](#contextadminbroadcastchannel-event-data) |
| Manage users (create, delete, set claims) | `admin.auth` | [admin.auth](#contextadminauth) |
| Cache data with KV | `admin.kv(namespace)` | [admin.kv()](#contextadminkvnamespace) |
| Search by vector similarity | `admin.vector(index)` | [admin.vector()](#contextadminvectorindex) |
| Send push notifications | `admin.push` | [admin.push](#contextadminpush) |
| Send email through the configured EmailProvider | `email` | [context.email](#contextemail) |
| Upload/download files directly | `storage` | [context.storage](#contextstorage) |
| Check who made this request | `auth` | [context.auth](#contextauth) |
| Get URL path parameters | `params` | [context.params](#contextparams) |
| Know what triggered this function | `trigger` / `data` | [context.trigger](#contexttrigger) |
| Keep background work alive after returning | `waitUntil(promise)` | [context.waitUntil](#contextwaituntilpromise) |

---

## context.admin.table(name)

Functions and plugins use `admin.table(name)` for trusted access to configured D1 and DO business tables. For example, `await admin.table('posts').where('status', '==', 'draft').getList()`. System tables are not accessible. The trusted server-only `searchRelated` capability validates the source and related tables against the same catalog, requires D1 tables, and is not a public HTTP or SDK operation.

Raw SQL is not exposed through function contexts. Use the table API for application data.

## Context Overview

```typescript
interface FunctionContext {
  waitUntil(promise: Promise<unknown>): void; // Keep background work alive after returning
  admin: FunctionAdminContext;   // Server SDK — full access to all services
  auth: AuthContext | null;      // Current user (if request is authenticated)
  params: Record<string, string>; // Dynamic route params from [param] segments
  env?: Record<string, unknown>; // Worker environment variables, secrets, and bindings
  trigger?: {                    // Single-database trigger metadata
    table?: string;
    event?: 'insert' | 'update' | 'delete';
  };
  request: Request;              // The original HTTP Request object
  email?: EmailSender;           // Configured EmailProvider sender
  storage?: StorageClient;       // R2 storage (if binding exists)
  analytics?: AnalyticsClient;   // Analytics Engine (if binding exists)
  data?: {                       // DB trigger data (trigger functions only)
    before?: Record<string, any>;
    after?: Record<string, any>;
  };
}
```

:::info Admin SDK Coverage
The `context.admin` methods documented here are the same server-side surfaces exposed by all Admin SDKs.
:::

## context.waitUntil(promise)

Schedule background work without delaying the HTTP App Function response. On
Cloudflare Workers this delegates to `ExecutionContext.waitUntil()`. In the
self-hosted runtime the promise remains attached to the long-lived server
process and its rejection is observed.

```typescript
export default defineFunction({
  trigger: { type: 'http', method: 'POST' },
  async handler(context) {
    context.waitUntil(
      context.admin.table('jobs').insert({ status: 'queued' }),
    );
    return new Response(null, { status: 202 });
  },
});
```

Use this only for work that may safely finish after the response. Perform
authorization and request validation before scheduling it, and persist enough
state to report eventual failure when the caller needs a durable result.

## context.admin.table(name)

Query or modify a business table declared in `database.tables` or registered by a plugin. App Functions and plugins use the primary database directly; there is no database namespace or instance selector.

```typescript
const viewer = context.auth;
if (!viewer) return Response.json({ message: 'Authentication required' }, { status: 401 });
const posts = context.admin.table('posts');

const { items } = await posts
  .where('status', '==', 'published')
  .where('authorId', '==', viewer.id)
  .limit(10)
  .getList();

return Response.json({ items });
```

:::warning Trusted server context
`context.admin.table()` bypasses client table access rules. It cannot access internal tables such as `_users`. Authorize the caller and scope the query explicitly before returning records or changing data.
:::

`admin.table(name).searchRelated(input)` is available only in trusted code. The public table API and public SDKs do not expose related search.

## context.admin.broadcast(channel, event, data)

Broadcast a message to database-live subscribers on a specific channel. This enables server-initiated push to DB live WebSocket subscribers.

```typescript
// Notify database-live subscribers of the "updates" channel
await context.admin.broadcast('dblive:$broadcast:updates', 'new-post', {
  id: 'post-123',
  title: 'Breaking News',
});

// Broadcast a system notification to database-live subscribers
await context.admin.broadcast('dblive:$broadcast:system', 'maintenance', {
  message: 'Scheduled maintenance in 30 minutes',
  scheduledAt: '2025-03-01T06:00:00Z',
});
```

## context.admin.auth

Server-side user management API. Provides full control over user accounts, custom claims, and sessions.

```typescript
// Get a user by ID
const user = await context.admin.auth.getUser('user-id');

// List users with pagination
const { users, cursor } = await context.admin.auth.listUsers({
  limit: 50,
  cursor: 'previous-cursor',
});

// Create a new user
const newUser = await context.admin.auth.createUser({
  email: 'admin@example.com',
  password: 'securePassword',
  displayName: 'Admin User',
  role: 'admin',
});

// Update a user
await context.admin.auth.updateUser('user-id', {
  displayName: 'Updated Name',
  role: 'moderator',
});

// Delete a user
await context.admin.auth.deleteUser('user-id');

// Set custom JWT claims
await context.admin.auth.setCustomClaims('user-id', {
  plan: 'pro',
  features: ['export', 'analytics'],
});

// Revoke all sessions (force re-login)
await context.admin.auth.revokeAllSessions('user-id');
```

### admin.auth Methods

| Method | Description |
|--------|-------------|
| `getUser(userId)` | Retrieve a user record by ID |
| `listUsers(options?)` | List users with cursor-based pagination |
| `createUser(data)` | Create a new user (email, password, displayName, role) |
| `updateUser(userId, data)` | Update user fields |
| `deleteUser(userId)` | Delete a user and clean up related records |
| `setCustomClaims(userId, claims)` | Set custom claims that are injected into JWT on refresh |
| `revokeAllSessions(userId)` | Invalidate all sessions, forcing re-authentication |

## context.admin.kv(namespace)

Access user-defined KV namespaces declared in `config.kv`. This is separate
from FlareBase's internal KV caches, such as pending WebSocket slots and push
delivery logs. OAuth callback authority is atomically consumed by a Durable
Object and is not available through KV or this API.

```typescript
// flarebase.config.ts
export default defineConfig({
  kv: {
    cache: { binding: 'CACHE_KV' },
  },
});

// In your App Function
const kv = context.admin.kv('cache');

// Set a value
await kv.set('page:home', JSON.stringify({ html: '<h1>Hello</h1>' }), {
  ttl: 3600,  // 1 hour TTL
});

// Get a value
const cached = await kv.get('page:home');

// Delete a value
await kv.delete('page:home');

// List keys
const keys = await kv.list({ prefix: 'page:' });
```

## context.admin.vector(index)

Access Vectorize indexes declared in `config.vectorize`. Enables vector similarity search for semantic retrieval and ranking workflows.

```typescript
// flarebase.config.ts
export default defineConfig({
  vectorize: {
    embeddings: {
      dimensions: 1536,
      metric: 'cosine',
    },
  },
});

// In your App Function
const vector = context.admin.vector('embeddings');

// Insert vectors
await vector.upsert([
  { id: 'doc-1', values: [0.1, 0.2, ...], metadata: { title: 'Guide' } },
  { id: 'doc-2', values: [0.3, 0.4, ...], metadata: { title: 'Tutorial' } },
]);

// Search similar vectors
const results = await vector.search([0.15, 0.25, ...], {
  topK: 5,
  returnMetadata: true,
});
```

## context.admin.push

Push notification management for sending notifications to user devices via FCM.

```typescript
// Send a notification to all of a user's registered devices
const result = await context.admin.push.send('user-id', {
  title: 'New Message',
  body: 'You have a new message from Jane',
});
// result: { sent: 2, failed: 0, removed: 0 }

// Send to multiple users at once (server chunks internally at 500)
const result = await context.admin.push.sendMany(
  ['user-1', 'user-2', 'user-3'],
  { title: 'System Update', body: 'New features available!' }
);

// Get registered device tokens for a user (token values are NOT exposed)
const tokens = await context.admin.push.getTokens('user-id');
// [{ deviceId, platform, updatedAt, deviceInfo?, metadata? }]

// Get push send logs for a user (last 24 hours)
const logs = await context.admin.push.getLogs('user-id', 50);
// [{ sentAt, userId, platform, status, collapseId?, error? }]

// Send directly to an FCM token (bypasses KV storage, Service Key only)
await context.admin.push.sendToToken('fcm-token-string', {
  title: 'Direct Push',
  body: 'Sent to a specific device token',
}, 'android');

// Send to an FCM topic
await context.admin.push.sendToTopic('news', {
  title: 'Breaking News',
  body: 'New article published',
});

// Broadcast to all devices via /topics/all
await context.admin.push.broadcast({
  title: 'Maintenance Notice',
  body: 'Scheduled maintenance in 30 minutes',
});
```

### admin.push Methods

| Method | Description |
|--------|-------------|
| `send(userId, payload)` | Send a notification to all of a user's registered devices |
| `sendMany(userIds, payload)` | Send to multiple users (no limit -- server chunks at 500) |
| `getTokens(userId)` | List registered device tokens for a user (token values not exposed) |
| `getLogs(userId, limit?)` | Get push send logs for a user (last 24 hours) |
| `sendToToken(token, payload, platform?)` | Send directly using an FCM token (Service Key only) |
| `sendToTopic(topic, payload)` | Send to an FCM topic (Service Key only) |
| `broadcast(payload)` | Broadcast to all devices via `/topics/all` (Service Key only) |

## context.email

Send email from App Functions through the configured FlareBase `email` provider.
This uses the same EmailProvider adapter as auth emails, including Cloudflare
Email Service Workers `send_email` bindings and REST fallback when configured.
`email.supportsIdempotency` is `true` only when the configured adapter can
guarantee provider-side deduplication. On those providers, pass a stable,
non-empty `idempotencyKey` of at most 256 characters when a durable outbox may
retry an ambiguous request.

```typescript
export const POST = defineFunction(async ({ email, request }) => {
  if (!email) {
    return Response.json({ error: 'Email provider is not configured' }, { status: 503 });
  }

  const body = await request.json();
  const result = await email.send({
    to: body.to,
    subject: 'You were invited',
    html: '<p>Open your workspace invitation.</p>',
    ...(email.supportsIdempotency
      ? { idempotencyKey: `workspace-invite-${body.inviteId}` }
      : {}),
  });

  return Response.json(result);
});
```

If no email provider is configured, `context.email` is `undefined`. Handle that
case explicitly for product flows such as invitations or transactional notices.

## context.storage

R2 storage adapter for file operations. Only available if the R2 binding exists in your Cloudflare environment.

```typescript
// Upload a file
await context.storage.put('avatars/user-123.jpg', fileBuffer, {
  contentType: 'image/jpeg',
});

// Get a file
const file = await context.storage.get('avatars/user-123.jpg');
if (file) {
  console.log(file.size, file.contentType, file.etag);
}

// Read metadata without the body. Both get() and head() expose the R2 ETag.
const metadata = await context.storage.head('avatars/user-123.jpg');

// Delete a file
await context.storage.delete('avatars/user-123.jpg');

// Generate a signed URL
const url = await context.storage.getSignedUrl('reports/q1.pdf', {
  expiresIn: 3600,  // 1 hour
});
```

## context.analytics

Analytics Engine adapter for recording custom business events. Available if the `ANALYTICS` binding exists.

```typescript
// Record a custom event
context.analytics.writeDataPoint({
  indexes: [context.auth?.id || 'anonymous'],
  blobs: ['purchase', 'pro-plan', 'monthly'],
  doubles: [29.99, Date.now()],
});
```

In self-hosted environments, analytics data falls back to a local SQLite file (`analytics.db`).

## context.auth

The current user's authentication information, extracted from the JWT. `null` if the request is unauthenticated.

```typescript
if (context.auth) {
  console.log(context.auth.id);           // User ID
  console.log(context.auth.email);        // Email address
  console.log(context.auth.role);         // User role
  console.log(context.auth.isAnonymous);  // Whether the user is anonymous
  console.log(context.auth.custom);       // Custom claims from JWT
}
```

## context.params

Dynamic route parameters captured from `[param]` segments in the file path. Only populated for HTTP functions with dynamic routes.

```typescript
// functions/users/[userId]/posts/[postId].ts
// URL: /api/functions/users/abc123/posts/post-456

export const GET = defineFunction(async ({ params, admin }) => {
  // params.userId = 'abc123'
  // params.postId = 'post-456'
  const post = await admin.table('posts').getOne(params.postId);
  if (post.authorId !== params.userId) {
    return Response.json({ code: 404, message: 'Post not found.' }, { status: 404 });
  }

  return Response.json(post);
});
```

For trigger functions (DB, schedule, auth), `params` is an empty object.

## context.trigger

For single-database trigger functions, `context.trigger` contains `table` and `event` (`insert`, `update`, or `delete`). It has no database namespace or instance ID. The function runs after commit; `data.before` and `data.after` hold the applicable committed row snapshots.

## context.request

The original HTTP `Request` object. Available for all trigger types, though most useful for HTTP triggers.

```typescript
// functions/webhook.ts
import { defineFunction } from 'flarebase';

export const POST = defineFunction(async (context) => {
  const body = await context.request.json();
  const ip = context.request.headers.get('cf-connecting-ip');
  const userAgent = context.request.headers.get('user-agent');

  await context.admin.table('webhooks').insert({
    payload: body,
    sourceIp: ip,
  });

  return Response.json({ received: true });
});
```

## Internal Headers

### `X-FlareBase-Call-Depth`

FlareBase uses the `X-FlareBase-Call-Depth` header internally to track the depth of function-to-function calls. This prevents infinite loops when Durable Objects call back to the Worker (e.g., a DB trigger function that writes to a table, which fires another trigger).

- The header is automatically incremented on each cross-boundary call.
- If the call depth exceeds the internal limit, the request is rejected to prevent runaway recursion.
- This is handled transparently by the runtime — application code typically does not need to read or set this header.

:::note Internal use only
`X-FlareBase-Call-Depth` is managed by the FlareBase runtime. You do not need to set it manually. It is documented here for awareness when debugging unexpected `500` errors in deeply nested trigger chains.
:::

---

## Full Example

A complete function using multiple context APIs:

```typescript
// functions/processOrder.ts
import { defineFunction } from 'flarebase';

export default defineFunction({
  trigger: { type: 'db', table: 'orders', event: 'create' },
  handler: async (context) => {
    const order = context.data?.after;
    if (!order) return;

    // Create activity record
    await context.admin.table('activity').insert({
      type: 'order_placed',
      userId: order.userId,
      orderId: order.id,
    });

    // Notify connected clients
    await context.admin.broadcast('dblive:$broadcast:orders', 'new-order', {
      orderId: order.id,
      total: order.total,
    });

    // Log analytics event
    context.analytics?.writeDataPoint({
      indexes: [order.userId],
      blobs: ['order', order.productId],
      doubles: [order.total, Date.now()],
    });
  },
});
```
