---
sidebar_position: 1
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Quickstart

Get FlareBase running in under 5 minutes.

## 1. Install and start

Configure Git read access for the private FlareBase repository. With npm 12, add `allow-git=root` to the project's `.npmrc`. Pin a published Git tag containing the prebuilt package. The `v1.0.0` tag below is an example, not a publication announcement; a merge to `master` does not publish it. For Cloudflare development or deployment, also install the pinned Wrangler peer; an SDK-only project does not need it.

```json
{
  "dependencies": {
    "flarebase": "git+ssh://git@github.com/eslizn/flarebase.git#v1.0.0"
  },
  "devDependencies": {
    "wrangler": "4.114.0"
  }
}
```

```bash
npm install
node --input-type=module -e 'import { run } from "flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
cp .env.example .env.local
npm run dev -- --env-file .env.local
```

The initializer writes `flarebase.config.ts`, a sample function, a single credential-free `.env.example`, and npm scripts. The `.env.local` name is your choice, not a CLI default; `dev` fills missing JWT keys in the selected private file. Keep it out of Git. Open the [Admin Dashboard](http://localhost:8787/admin) or call `GET /api/functions/health`. Add `--open` to open the dashboard automatically.

## 2. Choose an SDK entry point

The same Git dependency provides `flarebase/web` for browsers, `flarebase/admin` for trusted services, `flarebase/ssr` for session-aware servers, `flarebase/auth-ui-react` for React, and `flarebase/react-native` for mobile clients. React and React Native projects supply their platform dependencies. Custom Worker entry points can import the Cloudflare preset from `flarebase/platforms/cloudflare`; generated projects already use the preset internally.

## 3. Define Your First Table

Add your first table to the primary database in `flarebase.config.ts`:

```typescript
import { defineConfig } from 'flarebase';
import { rateLimiting } from './config/rate-limits';

export default defineConfig({
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string', required: true },
          content: { type: 'text' },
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

The local dev server reloads automatically. Once the config updates, the `posts` table appears in the dashboard.

You can also add a table from the local Admin Dashboard's schema editor. It writes back to `database.tables` in `flarebase.config.ts`.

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
await client.table('posts').insert({
  title: 'Hello FlareBase!',
  content: 'My first post.',
});

// Query records
const posts = await client.table('posts')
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
await client.table('posts').insert({
  title: 'Hello FlareBase!',
  content: 'My first post.',
});

// Query records
const posts = await client.table('posts')
  .where('title', 'contains', 'Hello')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();
```

</TabItem>
</Tabs>

:::tip One table catalog per deployment
Define tables under `database.tables` and access them with `client.table(name)`.
Tables default to D1; use `storage: 'do'` for a dedicated SQLite Durable Object.
Use fields such as `ownerId` or `workspaceId` and table access rules to control
which rows a user can read or change. A query filter is not an access rule.

See [Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation) for details.
:::

## 5. Deploy Or Package

```bash
# Cloudflare Edge (global serverless)
npm run flarebase -- deploy

# Docker self-hosting
npm run flarebase -- docker build
npm run flarebase -- docker run --env-file .env.container

# Direct run (any Node.js server)
npm run flarebase -- dev --env-file .env.local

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
