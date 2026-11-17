---
sidebar_position: 1
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Quickstart

Get FlareBase running in under 5 minutes.

## 1. Install and start

Configure Git read access for the private FlareBase repository. With npm 12, add `allow-git=root` to the project's `.npmrc`. Put a published Git tag in `package.json`. The tag below is an example.

```json
{
  "dependencies": {
    "flarebase": "git+ssh://git@github.com/eslizn/flarebase.git#v0.5.0"
  }
}
```

```bash
npm install
node --input-type=module -e 'import { run } from "flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
npm run dev
```

The initializer writes `flarebase.config.ts`, a sample function, development environment files, and npm scripts. Open the [Admin Dashboard](http://localhost:8787/admin) or call `GET /api/functions/health`. Use `npm run dev -- --open` to open the dashboard automatically.

## 2. Choose an SDK entry point

The same Git dependency provides `flarebase/web` for browsers, `flarebase/admin` for trusted services, `flarebase/ssr` for session-aware servers, `flarebase/auth-ui-react` for React, and `flarebase/react-native` for mobile clients. React and React Native projects supply their platform dependencies.

## 3. Define Your First Table

Add your first DB block to `flarebase.config.ts`:

```typescript
import { defineConfig } from 'flarebase';
import { rateLimiting } from './config/rate-limits';

export default defineConfig({
  databases: {
    app: {
      tables: {
        posts: {
          schema: {
            title: { type: 'string', required: true },
            content: { type: 'text' },
          },
        },
      },
    },
  },

  auth: {
    emailAuth: true,
  },

  storage: {
    buckets: {
      uploads: {},
    },
  },

  serviceKeys: {
    keys: [
      {
        kid: 'root',
        tier: 'root',
        scopes: ['*'],
        secretSource: 'dashboard',
        secretRef: 'SERVICE_KEY',
      },
    ],
  },

  rateLimiting,

  cors: {
    origin: '*',
  },
});
```

The local dev server reloads automatically. Once the config updates, the `app.posts` table appears in the dashboard and SDK calls below will work as-is.

If you prefer, you can do the same thing from the local Admin Dashboard in dev mode: create a database block first, then add the first table from the schema editor. Both flows write back to `flarebase.config.ts`.

## 4. Connect and Use

:::tip Localhost on mobile
`http://localhost:8787` works from the browser on your dev machine. For mobile runtimes, use a device-reachable address instead:

- Android emulator: `http://10.0.2.2:8787`
- iOS simulator: `http://127.0.0.1:8787`
- Physical device: `http://<your-lan-ip>:8787`
:::

<Tabs groupId="sdk-language">
<TabItem value="js" label="JavaScript" default>

```typescript
import { createClient } from 'flarebase/web';

const client = createClient('http://localhost:8787');

// Sign up
await client.auth.signUp({ email: 'user@example.com', password: 'password123' });

// Create a record
await client.db('app').table('posts').insert({
  title: 'Hello FlareBase!',
  content: 'My first post.',
});

// Query records
const posts = await client.db('app').table('posts')
  .where('title', 'contains', 'Hello')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();
```

</TabItem>
<TabItem value="react-native" label="React Native">

```typescript
import { createClient } from 'flarebase/react-native';

const client = createClient('http://localhost:8787');

// Sign up
await client.auth.signUp({ email: 'user@example.com', password: 'password123' });

// Create a record
await client.db('app').table('posts').insert({
  title: 'Hello FlareBase!',
  content: 'My first post.',
});

// Query records
const posts = await client.db('app').table('posts')
  .where('title', 'contains', 'Hello')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();
```

</TabItem>
</Tabs>

:::tip DB Blocks — Two Types, Any Name
FlareBase databases are organized into **DB blocks**. There are only two types:

- **Single-instance** — one database, no instance ID needed (D1 by default). Example: `client.db('app')`
- **Dynamic** (`instance: true`) — one database per ID, physically isolated. Example: `client.db('notes', userId)`

The block name (`app`, `notes`, `team`, `store` — anything you want) is just a config key, not a reserved keyword. The quickstart uses a single-instance block; when you need per-user or per-team isolation, add a dynamic block in your config:

```typescript
// Single-instance block — one DB for everyone
const posts = await client.db('app').table('posts').getList();

// Dynamic block — one DB per instance ID (isolated)
const notes = await client.db('notes', userId).table('notes').getList();
```

See [Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation) for details.
:::

## 5. Deploy Or Package

```bash
# Cloudflare Edge (global serverless)
npm run flarebase -- deploy

# Docker self-hosting
npm run flarebase -- docker build
npm run flarebase -- docker run

# Direct run (any Node.js server)
npm run flarebase -- dev

# Portable local handoff
npm run flarebase -- pack --format portable

# Single-file archive handoff
npm run flarebase -- pack --format archive
```

`deploy`, `docker`, and `dev` are the three runtime environments. `pack` builds a distributable local artifact from that same app bundle when you want a portable launcher or archive instead of a cloud/container rollout.

## Next Steps

- [**Configuration →**](./configuration) — Customize your `flarebase.config.ts`
- [**Static Frontend →**](./static-frontend) — Configure prebuilt frontend asset serving
- [**Packaging →**](./packaging) — Create portable or archive local handoff builds
- [**Database →**](../database/client-sdk) — Learn CRUD operations
- [**Authentication →**](../authentication/email-password) — Set up user auth
