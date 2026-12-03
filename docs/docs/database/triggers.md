---
sidebar_position: 8
---

# Database Triggers

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Run server-side code automatically when database records are created, updated, or deleted. Database triggers are [App Functions](/docs/functions) with a `db` trigger type.

## Overview

A DB trigger fires **after** a CUD (Create/Update/Delete) operation completes. Triggers execute asynchronously via `ctx.waitUntil()` — they never block or delay the API response to the client. Triggers run for committed changes to configured tables in the primary D1 database.

```typescript
// functions/onPostCreated.ts
import { defineFunction } from 'flarebase';

export default defineFunction({
  trigger: { type: 'db', table: 'posts', event: 'insert' },
  handler: async ({ data, auth, admin }) => {
    await admin.table('activity').insert({
      type: 'new_post',
      postId: data.after.id,
      userId: auth?.id,
    });
  },
});
```

Place trigger files in the `functions/` directory. They are automatically discovered and bundled during `npm run flarebase -- deploy`.

## Events

| Event | Fires when | `data.before` | `data.after` |
|-------|-----------|---------------|--------------|
| `insert` | A new record is inserted | — | New record |
| `update` | An existing record is updated | Previous record | Updated record |
| `delete` | A record is deleted | Deleted record | — |

## Handler Context

Every DB trigger handler receives these context objects:

| Context | Description |
|---------|-------------|
| `data.before` | The record **before** the operation (`update`, `delete`) |
| `data.after` | The record **after** the operation (`insert`, `update`) |
| `auth` | The user who performed the operation (`null` if unauthenticated or Service Key without JWT) |
| `admin` | Admin SDK instance — trusted access to configured business tables, auth and storage. |

The `admin` context mirrors the same server-side capabilities exposed by all Admin SDKs.

### Trigger Source Info

For a database trigger, `context.trigger` contains the table name and the
`insert`, `update`, or `delete` event. It has no namespace or instance ID.

## Examples

### Activity log

```typescript
export default defineFunction({
  trigger: { type: 'db', table: 'posts', event: 'insert' },
  handler: async ({ data, auth, admin }) => {
    await admin.table('activity_log').insert({
      action: 'post_created',
      targetId: data.after.id,
      userId: auth?.id,
      metadata: JSON.stringify({ title: data.after.title }),
    });
  },
});
```

### Counter update

```typescript
export default defineFunction({
  trigger: { type: 'db', table: 'comments', event: 'insert' },
  handler: async ({ data, admin }) => {
    await admin.table('posts').update(data.after.postId, {
      commentCount: increment(1),
    });
  },
});
```

### Change detection

```typescript
export default defineFunction({
  trigger: { type: 'db', table: 'orders', event: 'update' },
  handler: async ({ data, admin }) => {
    // Only act when status changes to 'shipped'
    if (data.before.status !== 'shipped' && data.after.status === 'shipped') {
      await admin.table('notifications').insert({
        userId: data.after.userId,
        type: 'order_shipped',
        orderId: data.after.id,
      });
    }
  },
});
```

### Cascade delete

```typescript
export default defineFunction({
  trigger: { type: 'db', table: 'posts', event: 'delete' },
  handler: async ({ data, admin }) => {
    // Delete all comments for the deleted post
    await admin.table('comments')
      .where('postId', '==', data.before.id)
      .deleteMany();
  },
});
```

### External webhook

```typescript
export default defineFunction({
  trigger: { type: 'db', table: 'orders', event: 'insert' },
  handler: async ({ data }) => {
    await fetch('https://hooks.slack.com/services/T.../B.../xxx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `New order #${data.after.id} — $${data.after.total}`,
      }),
    });
  },
});
```

## Cross-Table Access

A trigger can write other configured tables through `admin.table()`. These writes occur after the source transaction and are not atomic with it.

```typescript
export default defineFunction({
  trigger: { type: 'db', table: 'orders', event: 'insert' },
  handler: async ({ data, admin }) => {
    // Write an analytics event
    await admin.table('analytics').insert({
      event: 'order_placed',
      amount: data.after.total,
    });

    // Route the notification by the recipient field in the shared inbox table
    await admin.table('inbox').insert({
      userId: data.after.sellerId,
      type: 'new_order',
      orderId: data.after.id,
    });
  },
});
```

## Execution Model

- **Async**: Triggers run via `ctx.waitUntil()` after the API response is sent. The client gets their CUD response immediately.
- **Bounded batch dispatch**: One committed batch uses one registry snapshot and one `ctx.waitUntil()` owner, with at most eight rows executing handlers concurrently. Matching handlers for a row retain registration order.
- **Best-effort**: If a trigger fails, the error is logged but the original operation is **not** rolled back. Triggers are independent of the source transaction.
- **No retry**: Failed triggers are not automatically retried. Design triggers to be idempotent where possible.

:::info See Also
- [App Functions Overview](/docs/functions) — Full function system (HTTP, schedule, authentication triggers)
- [Function Trigger Types](/docs/functions/triggers) — Advanced trigger configuration and cross-table patterns
- [Authentication Triggers](/docs/authentication/hooks) — Run backend logic during authentication events
:::
