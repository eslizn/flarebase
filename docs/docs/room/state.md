---
sidebar_position: 11
title: State (Room State)
description: Server-authoritative room state with shared, private, and server-only areas.
sidebar_label: State (Room State)
---


# State (Room State)

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

`room.state` is the authoritative core of Room.

Clients do not mutate room state directly. They send actions, the server validates them in `handlers.actions`, and the runtime syncs only the changed fields back to clients.

## Three State Areas

| Area | Who can read it | Who can write it | Good for |
| --- | --- | --- | --- |
| `sharedState` | Everyone in the room | Server only | Board state, score, phase, shared counters |
| `playerState` | The owning player only | Server only | HP, private hand, inventory, personal cooldowns |
| `serverState` | Server only | Server only | RNG seeds, anti-cheat data, internal caches |

## Client Surface

Assume `room` is an authenticated room client created with `client.room(...)`.

```ts
const shared = room.state.getShared();
const mine = room.state.getMine();

room.state.onSharedChange((state) => renderBoard(state));
await room.state.send('MOVE', { x: 5, y: 3 });
```

## Server Surface

`room.state.send(...)` maps to `handlers.actions` on the server.

```ts
rooms: {
  game: {
    state: {
      actions: {
        MOVE: (payload, room, sender) => {
          room.setPlayerState(sender.userId, (state) => ({
            ...state,
            position: { x: payload.x, y: payload.y },
          }));
          return { ok: true };
        },
      },
    },
  },
}
```

The main server APIs are:

- `room.getSharedState()` / `room.setSharedState(...)`
- `room.player(userId)` / `room.players()`
- `room.setPlayerState(userId, ...)`
- `room.getServerState()` / `room.setServerState(...)`
- `room.saveState()`

## State vs Other Room Capabilities

- Use [Members](/docs/room/members) for presence and lightweight ephemeral member state.
- Use [Signals](/docs/room/signals) for fire-and-forget events that should not become source of truth.
- Use [Meta](/docs/room/meta) for lobby-safe information that can be fetched before join.

## Hooks and Persistence

- `hooks.state.onStateChange(delta, room, ctx)` lets you mirror or observe authoritative changes.
- `room.saveState()` forces immediate persistence for critical updates.
- State survives hibernation according to `stateSaveInterval` and `stateTTL`. See [Advanced](/docs/room/advanced).

## Related Docs

- [Client SDK](/docs/room/client-sdk)
- [Server Hooks and Actions](/docs/room/server)
- [Advanced](/docs/room/advanced)
