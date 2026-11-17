<p align="center">
  <a href="https://github.com/eslizn/flarebase">
    <img src="https://raw.githubusercontent.com/flarebase/flarebase/main/docs/static/img/logo-icon.svg" alt="FlareBase Logo" width="72" />
  </a>
</p>

<h1 align="center">@flarebase/ssr</h1>

<p align="center">
  <b>Server-side auth and data helpers for FlareBase</b><br>
  Cookie-based session handling for SSR frameworks like Next.js, Remix, Nuxt, and SvelteKit
</p>

<p align="center">
  <a href="https://github.com/eslizn/flarebase/blob/master/README.md"><img src="https://img.shields.io/npm/v/%40flarebase%2Fssr?color=brightgreen" alt="npm"></a>&nbsp;
  <a href="../../../../../docs/docs/sdks/nextjs.md"><img src="https://img.shields.io/badge/docs-ssr-blue" alt="Docs"></a>&nbsp;
  <a href="https://github.com/eslizn/flarebase/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  Next.js · Remix · Nuxt · SvelteKit · Hono SSR
</p>

<p align="center">
  <a href="../../../../../docs/docs/sdks/nextjs.md"><b>Next.js Guide</b></a> ·
  <a href="../../../../../docs/docs/sdks/client-vs-server.md"><b>Client vs Server</b></a> ·
  <a href="../../../../../docs/docs/authentication/overview.mdx"><b>Authentication</b></a>
</p>

---

`@flarebase/ssr` is the package you use when server-side code should run as the current signed-in user via cookies.

It is built for:

- Server Components
- Route Handlers
- loaders and actions
- SSR middleware and request handlers
- cookie-based session transfer between server and browser code

If you are writing browser code, use [`@flarebase/web`](https://github.com/eslizn/flarebase/blob/master/README.md). If you need privileged admin access from the server, use [`@flarebase/admin`](https://github.com/eslizn/flarebase/blob/master/README.md).

FlareBase is the open-source edge-native BaaS that runs on Edge, Docker, and Node.js.

This package is one part of the wider FlareBase platform. For the full platform, CLI, Admin Dashboard, server runtime, docs, and all public SDKs, see the main repository: [flarebase/flarebase](https://github.com/eslizn/flarebase).

> Beta: the package is already usable, but some APIs may still evolve before general availability.

## Documentation Map

- [Next.js Integration](../../../../../docs/docs/sdks/nextjs.md)
  End-to-end SSR and client setup
- [Client vs Server SDKs](../../../../../docs/docs/sdks/client-vs-server.md)
  Pick the right package for each runtime
- [Authentication](../../../../../docs/docs/authentication/overview.mdx)
  Session, OAuth, MFA, and cookie-backed auth concepts
- [Database Client SDK](../../../../../docs/docs/database/client-sdk.md)
  Query patterns that also apply to SSR DB access

## For AI Coding Assistants

This package ships with an `llms.txt` file for AI-assisted SSR integration.

You can find it:

- after install: `node_modules/@flarebase/ssr/llms.txt`
- in the repository: [llms.txt](https://github.com/eslizn/flarebase/blob/master/packages/sdk/js/packages/ssr/llms.txt)

Use it when you want an agent to:

- set up a cookie adapter correctly
- keep browser auth code out of server components
- avoid mixing `ssr`, `web`, and `admin`
- use `getUser()`, `getSession()`, `setSession()`, and `clearSession()` correctly

## Installation

```bash
npm install # after declaring the pinned FlareBase Git dependencyngside it:

```bash
npm install # after declaring the pinned FlareBase Git dependencynt } from 'flarebase/ssr';
import { cookies } from 'next/headers';

export async function createFlareBaseServer() {
  const cookieStore = await cookies();

  return createServerClient(process.env.FLAREBASE_URL!, {
    cookies: {
      get: (name) => cookieStore.get(name)?.value,
      set: (name, value, options) => {
        try {
          cookieStore.set(name, value, options);
        } catch {
          // read-only contexts such as some Server Components
        }
      },
      delete: (name) => {
        try {
          cookieStore.delete(name);
        } catch {
          // read-only contexts such as some Server Components
        }
      },
    },
  });
}
```

Then use it inside a server-side request flow:

```ts
const client = await createFlareBaseServer();
const user = client.getUser();

if (user) {
  const posts = await client.db('app').table('posts').getList();
  console.log(posts.items);
}
```

## What This Package Includes

| Surface | Included |
| --- | --- |
| Cookie-backed session tokens | Yes |
| Request-bound user context | Yes |
| `db(namespace, id?)` | Yes |
| `storage` and `functions` | Yes |
| Client-side sign-in UI | No |
| Database live subscriptions | No |
| Rooms / push / browser auth flows | No |
| Service Key admin user management | No |

## Cookie Store Contract

`createServerClient()` expects a cookie adapter with:

- `get(name)`
- `set(name, value, options?)`
- `delete(name)`

That makes it easy to adapt to framework-specific cookie stores while keeping one FlareBase interface.

## OAuth And Session Transfer

On the server, `@flarebase/ssr` is especially useful for:

- reading the current session from cookies
- writing tokens after a server-side OAuth callback
- clearing session cookies during server-side sign out

Example:

```ts
client.setSession({
  accessToken,
  refreshToken,
});

const session = client.getSession();
console.log(session.accessToken);
```

## Choose The Right Package

| Package | Use it for |
| --- | --- |
| `@flarebase/web` | Browser components and client-side auth flows |
| `@flarebase/ssr` | Server-side code acting as the current signed-in user via cookies |
| `@flarebase/admin` | Trusted server-side code with Service Key access |

## License

MIT
