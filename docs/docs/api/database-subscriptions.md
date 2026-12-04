---
sidebar_position: 4
---

# Database Subscriptions API

WebSocket-based real-time database change notifications with server-side filtering.

---

## Connection

Use the optional HTTP preflight first when you want a lightweight readiness check before opening a WebSocket:

### `GET /api/db/connect-check`

You can pass either a full `channel` or a table and optional document ID:

| Query Parameter | Type | Required | Description |
|---|---|---|---|
| `channel` | string | No | Full flat channel name such as `dblive:posts` or `dblive:$broadcast:news` |
| `table` | string | Conditionally | Table name when not using `channel` |
| `docId` | string | No | Optional document-specific subscription target |

Example:

```bash
curl "https://your-project.flarebase.example/api/db/connect-check?table=posts"
```

Successful response:

```json
{
  "ok": true,
  "type": "db_connect_ready",
  "category": "ready",
  "message": "Database live subscription preflight passed",
  "channel": "dblive:posts",
  "pendingCount": 0,
  "maxPending": 5
}
```

Open the WebSocket by passing either the same structured parameters or a complete `channel`:

```
wss://your-project.flarebase.example/api/db/subscribe?table=posts
```

Explicit channel form:

```
wss://your-project.flarebase.example/api/db/subscribe?channel=dblive:posts
```

---

## Authentication

After establishing the WebSocket connection, send an authentication message as the first message:

```json
{ "type": "auth", "token": "<accessToken>" }
```

On success, the server responds with:

```json
{ "type": "auth_success", "userId": "user_123" }
```

If the token is refreshed during the connection lifetime, the server sends:

```json
{ "type": "auth_refreshed", "userId": "user_123" }
```

On authentication failure:

```json
{ "type": "error", "code": "AUTH_FAILED", "message": "Invalid or expired token" }
```

---

## Client to Server Messages

### Subscribe

Subscribe to a channel to begin receiving database change events.

```json
{ "type": "subscribe", "channel": "dblive:posts" }
```

### Unsubscribe

Stop receiving events from a channel.

```json
{ "type": "unsubscribe", "channel": "dblive:posts" }
```

### Subscribe with Filters

Subscribe to a channel with optional server-side filters.

```json
{
  "type": "subscribe",
  "channel": "dblive:posts",
  "filters": [
    ["status", "==", "published"],
    ["authorId", "==", "user-123"]
  ],
  "orFilters": [
    ["category", "==", "news"],
    ["category", "==", "tech"]
  ]
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `channel` | string | Yes | Channel to subscribe to |
| `filters` | array | No | AND conditions — all must match |
| `orFilters` | array | No | OR conditions — any one match is sufficient |

Filter tuple format: `[field, operator, value]`. Max 5 conditions per filter array.

### Update Filters

Update filter conditions on an existing subscription without resubscribing.

```json
{
  "type": "update_filters",
  "channel": "dblive:posts",
  "filters": [["status", "==", "draft"]],
  "orFilters": null
}
```

Server responds with:

```json
{
  "type": "filters_updated",
  "channel": "dblive:posts",
  "serverFilter": true
}
```

Set `filters` or `orFilters` to `null` to clear that filter type.

### Ping

Send a keepalive ping to the server. Recommended ping interval: **30 seconds**.

```json
{ "type": "ping" }
```

The server responds with a `pong` message.

---

## Server to Client Messages

### `pong`

Response to a client `ping` message.

```json
{ "type": "pong" }
```

### `auth_success`

Authentication succeeded.

```json
{ "type": "auth_success", "userId": "user_123" }
```

### `auth_refreshed`

Token was refreshed during the connection. When a client's auth token is refreshed on a long-lived WebSocket connection, the server re-evaluates channel access and includes any channels the client lost access to.

```json
{
  "type": "auth_refreshed",
  "userId": "user_123",
  "revokedChannels": ["dblive:private_table"]
}
```

| Field | Type | Description |
|---|---|---|
| `userId` | string | The authenticated user ID |
| `revokedChannels` | string[] | List of channels the client lost access to after token refresh. Empty array if no channels were revoked. |

- The client should handle this by removing subscriptions for revoked channels
- This occurs when user roles/permissions change while connected
- If the refresh fails, the server responds with an `error` instead and preserves the existing auth

### `subscribed`

Successfully subscribed to a channel.

```json
{ "type": "subscribed", "channel": "dblive:posts", "serverFilter": false }
```

| Field | Type | Description |
|---|---|---|
| `channel` | string | The subscribed channel name |
| `serverFilter` | boolean | Whether server-side filtering is active for this subscription |

### `db_change`

A database change event on a subscribed table.

```json
{
  "type": "db_change",
  "channel": "dblive:posts",
  "table": "posts",
  "changeType": "added",
  "docId": "01J...",
  "data": {
    "id": "01J...",
    "title": "New Post",
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  "timestamp": "2026-01-01T00:00:00.000Z"
}
```

| Field | Type | Description |
|---|---|---|
| `channel` | string | The subscribed table or record channel |
| `table` | string | Table name where the change occurred |
| `changeType` | string | One of `added`, `modified`, or `removed` |
| `docId` | string | The document ID that changed |
| `data` | object | Committed record for `added`/`modified`; last record image for `removed` |
| `timestamp` | string | ISO 8601 timestamp of the change |

### `batch_changes`

Multiple changes delivered as a batch.

```json
{
  "type": "batch_changes",
  "channel": "dblive:posts",
  "changes": [
    { "event": "added", "docId": "01J...", "data": { "..." : "..." }, "timestamp": "..." },
    { "event": "modified", "docId": "01K...", "data": { "..." : "..." }, "timestamp": "..." }
  ],
  "total": 2
}
```

| Field | Type | Description |
|---|---|---|
| `channel` | string | The channel for these changes |
| `changes` | array | Array of visible changes, with `event`, `docId`, `data` and `timestamp` |
| `total` | number | Number of changes visible to this subscriber |

### `error`

An error occurred.

```json
{ "type": "error", "code": "AUTH_FAILED", "message": "Invalid or expired token" }
```

| Field | Type | Description |
|---|---|---|
| `code` | string | Machine-readable error code |
| `message` | string | Human-readable error description |

---

## Channel Patterns

| Pattern | Description |
|---|---|
| `dblive:{tableName}` | Authorized changes on a configured business table |
| `dblive:{tableName}:{docId}` | Authorized changes for one record; the ID cannot contain a colon |
| `dblive:$broadcast:{name}` | Custom messages, independent of record channels |
| `dblive:$presence:{name}` | Custom presence-related messages, independent of record channels |

Record changes are sent only after their write commits, and row access is
checked before delivery. Live does not retain events for replay; after a
reconnect, query the table again to recover any missed changes.

---

## Server-Side Broadcast

`POST /api/db/broadcast`

Send a message to the exact custom channel. Table channels cannot receive
custom broadcasts. Use a root Service Key or a key with the matching scope,
for example `db:channel:broadcast/news:broadcast` for `dblive:$broadcast:news`.
Custom channels do not apply table row rules or room membership.

**Auth**: Service Key required (`X-FlareBase-Service-Key` header)

| Request Body | Type | Required | Description |
|---|---|---|---|
| `channel` | string | Yes | Target database subscription channel |
| `event` | string | Yes | Event name |
| `payload` | object | No | Data to broadcast; defaults to an empty object |

```json
{
  "channel": "dblive:$broadcast:news",
  "event": "refresh",
  "payload": { "reason": "bulk-import-complete" }
}
```

**Response** `200`

```json
{ "ok": true }
```

| Error | Status | Description |
|---|---|---|
| Missing Service Key | `403` | `X-FlareBase-Service-Key` header not provided |
| Invalid Service Key | `401` | Service Key does not match or lacks the required channel scope |
