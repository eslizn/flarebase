<p align="center">
  <a href="https://github.com/eslizn/flarebase">
    <img src="https://raw.githubusercontent.com/flarebase/flarebase/main/docs/static/img/logo-icon.svg" alt="FlareBase Logo" width="72" />
  </a>
</p>

<h1 align="center">@flarebase/web</h1>

<p align="center">
  <b>Browser SDK for FlareBase</b><br>
  Auth, database, realtime, storage, functions, analytics, and rooms for modern web apps
</p>

<p align="center">
  <a href="https://github.com/eslizn/flarebase/blob/master/README.md"><img src="https://img.shields.io/npm/v/%40flarebase%2Fweb?color=brightgreen" alt="npm"></a>&nbsp;
  <a href="../../../../../docs/docs/database/client-sdk.md"><img src="https://img.shields.io/badge/docs-client_sdk-blue" alt="Docs"></a>&nbsp;
  <a href="https://github.com/eslizn/flarebase/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  React · Next.js · Vite · Vanilla TS · PWAs
</p>

<p align="center">
  <a href="../../../../../docs/docs/getting-started/quickstart.md"><b>Quickstart</b></a> ·
  <a href="../../../../../docs/docs/database/client-sdk.md"><b>Client SDK Docs</b></a> ·
  <a href="../../../../../docs/docs/database/subscriptions.md"><b>Database Live</b></a> ·
  <a href="../../../../../docs/docs/room/client-sdk.md"><b>Room Docs</b></a>
</p>

---

`@flarebase/web` is the main client SDK for browser environments.

It is designed for apps that need:

- user authentication with session persistence
- direct database access from the client through access rules
- live updates with `onSnapshot()`
- multiplayer and presence flows with rooms
- storage uploads and file URLs
- client-side function calls, analytics, and web push

If you need privileged or server-only access, use [`@flarebase/admin`](https://github.com/eslizn/flarebase/blob/master/README.md) instead.

FlareBase is the open-source edge-native BaaS that runs on Edge, Docker, and Node.js.

This package is one part of the wider FlareBase platform. For the full platform, CLI, Admin Dashboard, server runtime, docs, and all public SDKs, see the main repository: [flarebase/flarebase](https://github.com/eslizn/flarebase).

> Beta: the package is already usable, but some APIs may still evolve before general availability.

## Documentation Map

Use this README for the fast overview, then jump into the docs when you need depth:

- [Quickstart](../../../../../docs/docs/getting-started/quickstart.md)
  Create a project and run FlareBase locally
- [Client SDK](../../../../../docs/docs/database/client-sdk.md)
  Full browser SDK reference and query patterns
- [Database Subscriptions](../../../../../docs/docs/database/subscriptions.md)
  Live queries and `onSnapshot()` patterns
- [Authentication](../../../../../docs/docs/authentication/overview.mdx)
  Email/password, OAuth, MFA, sessions, passkeys
- [Room Client SDK](../../../../../docs/docs/room/client-sdk.md)
  Presence, state, members, and signals
- [Functions Client SDK](../../../../../docs/docs/functions/client-sdk.md)
  Calling FlareBase functions from the browser
- [Analytics Client SDK](../../../../../docs/docs/analytics/client-sdk.md)
  Event tracking from web clients
- [Push Client SDK](../../../../../docs/docs/push/client-sdk.md)
  Web push registration and client-side handling

## For AI Coding Assistants

This package ships with an `llms.txt` file for AI-assisted development.

Use it when you want an agent or code assistant to:

- avoid common API mistakes
- use the correct method signatures
- choose the right database and auth patterns
- prefer the documented FlareBase flow instead of guessing

You can find it:

- in this package after install: `node_modules/@flarebase/web/llms.txt`
- in the repository: [llms.txt](https://github.com/eslizn/flarebase/blob/master/packages/sdk/js/packages/web/llms.txt)

For deeper behavioral details, pair `llms.txt` with the docs linked above.

## Why This Package

Most browser SDKs stop at auth + CRUD.

`@flarebase/web` is meant to be the single browser entry point for the whole FlareBase app surface:

| Capability | Included |
|---|---|
| Auth | Email/password, OAuth, sessions, auth state |
| Database | Query, insert, update, delete |
| Database Live | `onSnapshot()` subscriptions |
| Rooms | Presence, room state, signals, and room summaries |
| Storage | Uploads, bucket access, file URLs |
| Functions | Call FlareBase functions from the browser |
| Analytics | Client-side analytics helpers |
| Push | Web push registration and message handling |

## Installation

```bash
npm install # after declaring the pinned FlareBase Git dependencyng a brand new project?

```bash
npm create flarebase@latest my-app
```

That scaffold creates a full FlareBase app and wires in the local CLI for development and deployment.

Read more: [Quickstart](../../../../../docs/docs/getting-started/quickstart.md)

## Recommended Project Layout

If you already have a frontend app, a good default is to create FlareBase inside that project as a dedicated subdirectory:

```bash
cd your-frontend-project
npm create flarebase@latest flarebase
```

That gives you a layout like:

```text
your-frontend-project/
  src/
  app/
  package.json
  flarebase/
    flarebase.config.ts
    functions/
    package.json
```

This is only a recommendation, not a requirement.

You can also:

- create FlareBase as a completely separate project
- keep frontend and backend in different repos
- use a different subdirectory name if that fits your monorepo better

The main thing we recommend is avoiding scaffolding directly into an existing app root unless that is intentionally how you want to organize the repo.

## Quick Start

```ts
import { createClient } from 'flarebase/web';

const client = createClient('https://your-project.flarebase.example', {
  refreshTokenTransport: 'httpOnlyCookie',
});

await client.auth.signIn({
  email: 'june@example.com',
  password: 'pass1234',
});

const posts = await client
  .db('app')
  .table('posts')
  .where('published', '==', true)
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();

const health = await client.functions.get('health');

console.log(posts.items, health);
```

This example assumes the server has `auth.session.cookie.enabled: true`. If it
does not, omit `refreshTokenTransport`; body transport remains the compatibility
default.

For local-first apps, `client.auth.sessionUserIdHint` exposes only the persisted
user-id marker needed to select an account-scoped offline cache before the
HttpOnly cookie refresh completes. It is not authenticated identity and must
never be used for authorization; `client.auth.currentUser` and the server remain
authoritative after session revalidation.

`app` in the example above is your database block name from `flarebase.config.ts`.

For instance databases, pass both a namespace and an id:

```ts
client.db('workspace', 'ws-123');
client.db('user', 'user-123');
```

Read more: [Client SDK](../../../../../docs/docs/database/client-sdk.md)

## Core API

Once you create a client, these are the main surfaces you will use:

- `client.auth`
  Sign up, sign in, sign out, OAuth, MFA flows, and auth state listeners
- `client.db(namespace, id?)`
  Query tables, mutate records, and subscribe to live changes
- `client.storage`
  Upload files and resolve bucket URLs
- `client.functions`
  Call app functions from the browser
- `client.room(namespace, roomId)`
  Join realtime rooms for presence, state sync, and signals
- `client.analytics`
  Send analytics data from the client
- `client.push`
  Register and manage web push flows

## Auth

### Email and password

```ts
await client.auth.signUp({
  email: 'june@example.com',
  password: 'pass1234',
  data: {
    displayName: 'June',
  },
});

await client.auth.signIn({
  email: 'june@example.com',
  password: 'pass1234',
});

client.auth.onAuthStateChange((user) => {
  console.log('auth changed:', user);
});
```

### OAuth

```ts
await client.auth.signInWithOAuth('google');

const result = await client.auth.handleOAuthCallback();
if (result) {
  console.log('signed in with OAuth:', result.user);
}
```

By default, the browser SDK uses `/auth/callback` on the current origin as the redirect target.

Call `handleOAuthCallback()` in a browser route, not a server route. FlareBase
returns callback fields in the URL fragment, scrubs them before storage or
network access, and binds the callback to the exact SDK-started flow. The
fragment carries a five-minute completion ticket, never a bearer credential;
the SDK atomically posts it to `/api/auth/oauth/exchange`. With the recommended
`httpOnlyCookie` transport, JavaScript receives no refresh token and FlareBase
owns a rotating `__Host-` HttpOnly cookie on HTTPS.

The SDK persists the exact ticket before exchange. If the response is lost or
local session persistence fails, retrying `handleOAuthCallback()` uses that same
ticket and receives the server's cached exact result without creating a second
session.

The server must enable `auth.session.cookie`, and every release app callback
must be HTTPS and match `auth.allowedRedirectUrls`. All credential-creating
auth requests are serialized across tabs. A persisted auth epoch and pending
sign-out tombstone ensure a late sign-in, refresh, or OAuth response cannot
restore a session after sign-out.

Read more: [Authentication Docs](../../../../../docs/docs/authentication/overview.mdx)

## Database Queries

```ts
type Post = {
  id: string;
  title: string;
  published: boolean;
  createdAt: string;
};

const posts = client.db('app').table<Post>('posts');

const latest = await posts
  .where('published', '==', true)
  .orderBy('createdAt', 'desc')
  .limit(20)
  .getList();

await posts.insert({
  title: 'Hello FlareBase',
  published: true,
});
```

Read more: [Database Client SDK](../../../../../docs/docs/database/client-sdk.md)

## Database Live

```ts
const unsubscribe = client
  .db('app')
  .table('posts')
  .onSnapshot((snapshot) => {
    console.log(snapshot.items);
    console.log(snapshot.changes.added);
  });

// later
unsubscribe();
```

Use this for feeds, counters, collaborative UIs, moderation dashboards, or any UI that should react instantly to server-side changes.

Read more: [Database Subscriptions](../../../../../docs/docs/database/subscriptions.md)

## Storage

```ts
const bucket = client.storage.bucket('avatars');

await bucket.upload('me.jpg', file);

const publicUrl = bucket.getUrl('me.jpg');
console.log(publicUrl);
```

Read more: [Storage Docs](../../../../../docs/docs/storage/overview.mdx)

## Functions

```ts
const result = await client.functions.post('contact/send', {
  email: 'june@example.com',
  message: 'Hello from the web SDK',
});

console.log(result);
```

Read more: [Functions Client SDK](../../../../../docs/docs/functions/client-sdk.md)

## Rooms

```ts
const room = client.room('game', 'lobby-1');

const summary = await client.getRoomSummary('game', 'lobby-1');
console.log(summary.occupancy.activeMembers);

const summaries = await client.getRoomSummaries('game', ['lobby-1', 'lobby-2']);
console.log(summaries.items.map((item) => item.roomId));

const readiness = await client.checkRoomConnection('game', 'lobby-1');
console.log(readiness.ok);

await room.join();

room.leave();
```

Use rooms when you need:

- presence
- room state
- peer signals
- multiplayer coordination
- session-style realtime flows
Read more: [Room Client SDK](../../../../../docs/docs/room/client-sdk.md)

## Which FlareBase Package Should You Use?

| Package | Use it when |
|---|---|
| `@flarebase/web` | You are in the browser or another untrusted client runtime |
| `@flarebase/admin` | You need trusted server/admin access |
| `@flarebase/ssr` | You want cookie-based SSR helpers for frameworks like Next.js |
| `@flarebase/auth-ui-react` | You want headless React auth UI built on top of the web SDK |
| `@flarebase/react-native` | You are building a React Native app |

## Docs

- [Quickstart](../../../../../docs/docs/getting-started/quickstart.md)
- [Client SDK](../../../../../docs/docs/database/client-sdk.md)
- [Database Live](../../../../../docs/docs/database/subscriptions.md)
- [Room Client SDK](../../../../../docs/docs/room/client-sdk.md)
- [Authentication Docs](../../../../../docs/docs/authentication/overview.mdx)
- [Functions Client SDK](../../../../../docs/docs/functions/client-sdk.md)
- [Analytics Client SDK](../../../../../docs/docs/analytics/client-sdk.md)
- [Push Client SDK](../../../../../docs/docs/push/client-sdk.md)

## License

MIT
