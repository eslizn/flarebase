---
sidebar_position: 4
---

# Database Subscriptions & Room Internals

FlareBase uses different paths for committed database changes and
server-authoritative room state. Both use WebSockets, but a database
subscription is not a replay log or a multiplayer state store.

## Database Subscription Architecture

The Cloudflare runtime routes subscriptions through the deployment's
`DATABASE_LIVE` Durable Object binding. A shared hub handles subscriptions
and broadcasts; a topic is not a database, tenant, or Durable Object instance.

| Channel pattern | Example | Receives |
|---|---|---|
| `dblive:{table}` | `dblive:posts` | Authorized changes on one configured business table |
| `dblive:{table}:{docId}` | `dblive:posts:post-42` | Authorized changes to one record; the ID cannot contain a colon |
| `dblive:$broadcast:{name}` | `dblive:$broadcast:news` | Application messages, not database changes |
| `dblive:$presence:{name}` | `dblive:$presence:lobby` | Custom application messages; this does not automatically track members |

There is no namespace or instance segment. Use [Room Members](/docs/room/members)
for managed presence. Custom Live channels require authentication but do not
enforce a table's row rules or room membership. Do not put data there that
requires those restrictions.

## Authentication Handshake

Connect to `/api/db/subscribe` and send a JWT in the first WebSocket message,
not in a URL parameter. The Web and React Native SDKs handle the handshake and
re-authentication.

```json
{ "type": "auth", "token": "<accessToken>" }
```

The default authentication timeout is 5 seconds, configurable with
`databaseLive.authTimeoutMs`. An unauthenticated request to subscribe gets an
error. After a token refresh, `auth_refreshed` reports any revoked channels.
See [Database Subscriptions API](/docs/api/database-subscriptions) for the
wire messages and preflight endpoint.

## Event Propagation

```text
Table write → authorization and validation → commit to primary D1
              After commit → background publication → Live hub
                               → table and/or record subscribers
```

The Worker schedules notifications after a successful write. Rejected and
rolled-back writes do not emit changes; a failed Live delivery does not undo
the database commit. A delete event uses the last image of the deleted row.

Before sending a row event, the hub checks the subscriber's session and
evaluates the table's `read` rule against that row. Being allowed to subscribe
does not grant access to every row. Filters further narrow the stream; they
cannot grant access.

An individual notification is a `db_change` message with `changeType` set to
`added`, `modified`, or `removed`. A bulk write can send `batch_changes` to
compatible table subscribers; its `total` counts only changes visible to that
subscriber. Record-specific subscriptions receive individual notifications.
See the [subscription guide](/docs/database/subscriptions) for SDK callbacks
and `databaseLive.batchThreshold`.

### Server-Side Subscription Filters

A subscription can combine up to five AND filters with up to five OR filters.
For example, this receives a matching event only if the subscriber can read
that row and both the author check and at least one status check match:

```json
{
  "type": "subscribe",
  "channel": "dblive:posts",
  "filters": [["authorId", "==", "user-123"]],
  "orFilters": [["status", "==", "published"], ["status", "==", "featured"]]
}
```

Clients can replace filters using `update_filters` without opening a new
connection.

## WebSocket Hibernation and Reconnects

When the Live hub wakes, it can ask authenticated connections to re-register
in-memory filters using `FILTER_RESYNC`. The SDK handles this protocol;
hibernation does not itself require a new connection. An actual disconnect is
different: reconnect, authenticate, subscribe again, and query the current
authorized data. **Live does not retain missed events for replay.**

## Room Architecture

A deployment defines one Room type under `room`. Each ID passed to
`client.room(roomId)` selects a separate Room actor. Clients send actions;
server handlers under `room.handlers` choose how to update shared state,
player-private state, or server-only state. Rooms persist gameplay or
collaboration state separately from the primary business database.

Use [Room server hooks and actions](/docs/room/server) for handler signatures,
state persistence, timers, and member behavior. Use [Choosing Live Features](/docs/guides/choosing-live-features)
to choose between Room, database subscriptions, and Push.
