---
sidebar_position: 5
sidebar_label: Subscriptions
---


# Database Subscriptions

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Listen to real-time database changes with `onSnapshot`. Use `client.table(name)` for a configured business table.

## Table Subscription

```typescript
const unsubscribe = client.table('posts').onSnapshot((snapshot) => {
  console.log('Current posts:', snapshot.items);
  console.log('Added:', snapshot.changes.added);
  console.log('Modified:', snapshot.changes.modified);
  console.log('Removed:', snapshot.changes.removed);
});

// Stop listening
unsubscribe();
```

## Document Subscription

Subscribe to changes on a single document:

```typescript
const unsubscribe = client.table('posts').doc('post-id').onSnapshot((post, change) => {
  console.log(change.changeType, post);
});
```

When a change occurs, both the table-level subscription and the document-level subscription receive the event simultaneously (dual propagation).

## Filtered Subscriptions

Filter events using `where()`.

### JavaScript / TypeScript Default

On the JavaScript/TypeScript SDK, filtered table subscriptions now use server-side filtering by default, so the server only sends matching events:

```typescript
const unsubscribe = client.table('posts')
  .where('status', '==', 'published')
  .onSnapshot((snapshot) => {
    console.log(snapshot.items);
  });
```

This reduces bandwidth and client-side processing without any extra option.

If you intentionally want the old client-side behavior in JavaScript, opt out explicitly:

```typescript
const unsubscribe = client.table('posts')
  .where('status', '==', 'published')
  .onSnapshot((snapshot) => {
    console.log(snapshot.items);
  }, { serverFilter: false });
```

On Web and React Native, listeners on the same channel with the same server
filters share a connection. Different filters on that channel use separate
authenticated WebSockets: the SDK does not fall back to an unfiltered stream.
Unsubscribe unused listeners to release their connections. When a readable row
moves out of a server filter, Live sends a removal with its ID and no row data.

Server-side filters support AND conditions, OR conditions, 8 comparison operators, and runtime updates. See [Server-Side Filters](./server-side-filters) for the full guide.

:::note Admin SDKs
Database subscriptions are only available in the **Web and React Native SDKs**. The Admin SDK can publish [server-side broadcasts](#server-side-broadcast).
:::

## JavaScript Callback Shapes

JavaScript table subscriptions receive a `TableSnapshot<T>` object:

| Property | Type | Description |
|----------|------|-------------|
| `items` | `T[]` | Current rows visible to the subscription |
| `changes.added` | `T[]` | Rows newly added to the current result |
| `changes.modified` | `T[]` | Rows updated but still visible |
| `changes.removed` | `T[]` | Rows removed or no longer matching |

JavaScript document subscriptions receive `(data, change)`, where `change.changeType` is one of `added`, `modified`, or `removed`.

## Authentication

WebSocket connections require JWT authentication. The SDK handles this automatically — after connecting, it sends an auth message before any subscriptions. See [Architecture](/docs/architecture/database-live-internals#authentication-handshake) for protocol details.

Key behaviors:
- **Timeout**: 5000ms default
- **Token refresh**: The SDK automatically sends refreshed tokens. The server re-evaluates all subscriptions and revokes any that are no longer authorized.
- **`subscription_revoked` event**: Listen globally to handle permission changes:

```typescript
client.databaseLive.onError((error) => {
  if (error.code === 'SUBSCRIPTION_REVOKED') {
    console.warn('Subscription revoked:', error.message);
  }
});
```

### Token Refresh and Revoked Channels

When a client's auth token is refreshed on a long-lived WebSocket connection, the server re-evaluates channel access. The response includes any channels the client lost access to:

```json
{
  "type": "auth_refreshed",
  "userId": "user-123",
  "revokedChannels": ["dblive:private_table"]
}
```

| Field | Description |
|-------|-------------|
| `revokedChannels` | List of channels the client lost access to after token refresh |

- The client should handle this by removing subscriptions for revoked channels
- This occurs when user roles or permissions change while the client is connected
- If no channels are revoked, `revokedChannels` is an empty array
- If the refresh fails, existing auth is preserved and a non-fatal error is returned

## Batch Changes

When many changes occur simultaneously (e.g., bulk operations), the server batches them into a single `batch_changes` message instead of individual events. The batch threshold is **10 changes** by default.

JavaScript table subscriptions coalesce live changes into a single snapshot callback, so high-frequency UIs should batch their renders too.

### High-Frequency Update Pattern

For scenarios with very frequent updates (e.g., real-time analytics), consider debouncing your UI updates:

```typescript
let pending: Array<Record<string, unknown>> = [];

client.table('metrics').onSnapshot((snapshot) => {
  pending.push(
    ...snapshot.changes.added,
    ...snapshot.changes.modified,
    ...snapshot.changes.removed,
  );
  requestAnimationFrame(() => {
    if (pending.length > 0) {
      renderUpdates(pending);
      pending = [];
    }
  });
});
```

## Type-Safe Subscriptions

Use your generated types when you create the table ref:

```typescript
import type { Post } from './flarebase.d.ts';

// Typed subscription — snapshot.items is Post[]
const unsub = client.table<Post>('posts').onSnapshot((snapshot) => {
  console.log(snapshot.items[0]?.title); // TypeScript autocomplete
});
```

## Access Rules

Database subscriptions reuse the table's existing `read` access rule. No additional configuration is needed.

```typescript
export default defineConfig({
  database: {
    tables: {
      posts: {
        access: {
          read(auth, doc) { return auth !== null },  // also used for onSnapshot
        },
      },
    },
  },
});
```

The server enforces the table's read rule before delivering row changes. [Server-side filters](./server-side-filters) further narrow the stream; they do not grant access. After reconnecting, re-read authorized data because the Live channel does not replay missed changes.

## Connection Management

- **Auto-reconnect** — Reconnects automatically on disconnection with exponential backoff
- **Table-based** — Subscribe to the configured table or an individual record by ID
- **Tab token sync** — Auth/token state is synchronized across browser tabs
- **Hibernation recovery** — The Cloudflare actor can ask connected clients to re-register filters on wake. After an actual reconnect, query current data again; Live does not replay missed events.

## Server-Side Broadcast

Admin SDKs can send custom messages through the [broadcast API](/docs/api/database-subscriptions#server-side-broadcast).
Use a custom channel such as `dblive:$broadcast:news`, not a table channel.
Treat these messages as visible to authenticated subscribers; table read rules
and room membership do not apply.

```
POST /api/db/broadcast
```

**Headers:**
- `X-FlareBase-Service-Key: <your-service-key>` (required)
- `Content-Type: application/json`

**Body:**
```json
{
  "channel": "dblive:$broadcast:news",
  "event": "message",
  "payload": { "text": "System announcement" }
}
```

Inside App Functions, use `context.admin.broadcast()`:

```typescript
import { defineFunction } from '@eslizn/flarebase';

export default defineFunction({
  trigger: { type: 'db', table: 'public_news', event: 'insert' },
  handler: async ({ admin }) => {
    await admin.broadcast('dblive:$broadcast:news', 'refresh', {});
  },
});
```

:::tip Subscriptions vs Room
Database subscriptions deliver **database change events** — there's no server-side state management. If you need server-authoritative state (game logic, collaborative editing, etc.), use [Room](/docs/room) instead. For presence tracking and client-to-client messaging, use [Room Members](/docs/room/members) and [Room Signals](/docs/room/signals).
:::
