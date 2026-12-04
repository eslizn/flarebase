---
sidebar_position: 2
---


# Configuration

FlareBase is configured through a single `flarebase.config.ts` file at your project root. This file defines your primary database’s tables, authentication, storage, rooms, push notifications, native resources, access rules, handlers, service keys, rate limiting, and CORS settings.

:::note Config Ownership
`flarebase.config.ts` is the source of truth for **FlareBase-managed topology**: the primary table catalog, native resources, and managed cron definitions.

`flarebase dev` and `flarebase deploy` evaluate this config and generate the temporary Wrangler bindings they need from it.

`wrangler.toml` still exists, but it is the **Cloudflare runtime base template** for worker-level settings such as the Worker name, compatibility flags, assets, and advanced Wrangler-only options.
:::

## Runtime Variables and Secrets

A deployment decides which runtime values and secrets to supply. The CLI does
not recognize environment stages or look for files named `.env`,
`.env.development`, `.env.release`, or `.dev.vars` in your project. Copy the
single `.env.example` to a private file for each instance that uses one, and
never commit that copy or reuse another deployment's signing and OAuth keys.

| Entry point | Runtime inputs |
|---|---|
| `dev` | `--env-file <path>` or supported process variables. With an existing private file selected, the CLI fills missing JWT signing keys there. Without a file, supply both JWT keys through the process. |
| `deploy` | `--env-file <path>`, explicitly allowed process variables, or Workers Secrets. Cloudflare deploy credentials stay separate from Worker application secrets. |
| `docker run` (FlareBase CLI) | Requires `--env-file <path>` pointing to an existing private file. The CLI fills missing credentials and generates a Docker deployment ID if absent. Keep that file together with the named volume. |
| Pack launcher | `--env-file <path>`, `FLAREBASE_ENV_FILE`, or supported process variables. The launcher generates its own private runtime transport file; it does not read a project's default env file. |

For allowlists and precedence, see the [CLI reference](/docs/cli/reference).
The [Admin Dashboard](/docs/admin-dashboard) edits OAuth credentials only in
the writable file selected by `dev --env-file`. It does not write platform or
process secrets.

`release` controls the default access policy for application tables; it is
not an environment name. Running a local test with `release: true` enables
deny-by-default behavior without changing the instance's deployment target.

## Business Worker entry

Set top-level `main = "src/worker.ts"` in `wrangler.toml` to handle custom
routes or export business Durable Objects in the same Worker. Keep the
FlareBase bindings, migrations, and class exports, then add the business bindings and
migrations to the same file.

```typescript
// src/worker.ts
import flarebase from '../.flarebase/runtime/server/src/index.js';
export * from '../.flarebase/runtime/server/src/index.js';
export { GameSession } from './game-session.js';

export default {
  ...flarebase,
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/api/v1/status') {
      return Response.json({ online: true });
    }
    return flarebase.fetch(request, env, ctx);
  },
} satisfies typeof flarebase;
```

Delegating the other routes lets FlareBase handle authentication, functions,
assets, and the protected self-host startup routes. App bundling compiles the
business module and its imports into the staged Worker entry, with the
generated FlareBase runtime beside it. Docker and packed artifacts use that
staged entry. Restart `flarebase dev` after editing the business Worker or its
imports so it rebuilds the staged entry.

## The Big Picture

Before diving in, here's how the main pieces of `flarebase.config.ts` fit together:

```
flarebase.config.ts
├── baseUrl            ← Canonical server URL (OAuth callbacks, email links)
├── trustSelfHostedProxy ← Trust forwarded client IPs only behind your own proxy
├── release            ← Access policy for missing table rules: allow (false) or deny (true)
├── database.tables    ← Business tables on D1 (default) or per-table SQLite DO
├── auth               ← Login methods: email, OAuth, phone, passkeys, MFA
├── email              ← Email provider for verification, password reset, magic link
├── sms                ← SMS provider for phone OTP authentication
├── frontend           ← Optional prebuilt static frontend served by FlareBase
├── storage            ← File buckets with upload/download rules
├── databaseLive       ← Database subscription transport tuning
├── room               ← Server-authoritative real-time rooms (game state, etc.)
├── push               ← Push notification (FCM) configuration
├── kv / vectorize     ← Storage and vector search resources
├── functions          ← Timeout settings (functions live in functions/ dir)
├── plugins            ← First-party and community plugin extensions
├── serviceKeys        ← Server-side API keys for Admin SDKs and backend ops
├── captcha            ← Cloudflare Turnstile bot protection
├── cors               ← Cross-origin settings
├── rateLimiting       ← Per-group rate limits
├── api                ← Public API endpoint exposure settings
└── cloudflare         ← Extra Cloudflare config (cron triggers, etc.)
```

Every project uses one primary D1 database. App and plugin business tables
share a catalog, and a table can opt in to a dedicated SQLite Durable Object
using `storage: 'do'`. Authentication and control data stay in D1 behind
dedicated APIs. For DO tables, FlareBase stages the owned `TABLE_STORAGE`
binding and a SQLite class migration; do not define them in your project
Wrangler file. Keep `.flarebase/table-storage-migrations.json` with your
Cloudflare deployment records so future deploys preserve migration order.

## Basic Structure

Declare table schemas, indexes and access rules under `database.tables`.

```typescript
import { defineConfig } from 'flarebase';

export default defineConfig({
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'string', required: true, min: 1, max: 200 },
          content: { type: 'text' },
          authorId: { type: 'string', required: true },
          status: { type: 'string', enum: ['draft', 'published'], default: 'draft' },
        },
        indexes: [{ fields: ['authorId', 'createdAt'] }],
        fts: ['title', 'content'],
        access: {
          read: (_auth, row) => row.status === 'published',
          insert: (auth) => auth !== null,
          update: (auth, row) => auth?.id === row.authorId,
          delete: (auth, row) => auth?.id === row.authorId,
        },
        handlers: {
          hooks: {
            beforeInsert(auth) {
              if (!auth) throw new Error('Sign in before creating a post.');
              return { authorId: auth.id };
            },
          },
        },
      },
    },
  },

  auth: {
    allowedOAuthProviders: ['google', 'github'],
    anonymousAuth: true,
  },

  storage: {
    buckets: {
      avatars: {
        access: {
          read(auth, file) {
            return true;
          },
          write(auth, file) {
            return auth !== null;
          },
          delete(auth, file) {
            return auth !== null;
          },
        },
      },
    },
  },

  cors: {
    origin: ['https://my-app.com', 'http://localhost:3000'],
    credentials: true,
  },
});
```

## Preferred Config Grammar

For runtime product surfaces, FlareBase now prefers `access + handlers`.

- `access` decides whether an operation is allowed.
- `handlers.hooks` is for interception-style logic such as `before*`, `after*`, `enrich`, and delivery hooks.
- Plugin tables use the same schema, access and hook grammar in the primary catalog.

:::tip Release Mode
By default, `release` is `false` -- **access rules are not required** during development. All configured tables and storage buckets are accessible without explicit rules, letting you prototype freely.

Set `release: true` before production deployment to enforce **deny-by-default** -- any table or bucket without explicit access rules will reject all requests:

```typescript
export default defineConfig({
  release: true,
  database: { tables: { /* business tables */ } },
});
```

A table may omit its schema; only its automatic fields are stored until you declare more columns.

For rooms, release mode is also fail-closed: `metadata`, `join`, and `action` require either an explicit `access` rule or a `public.*` opt-in.
:::

## Schema Field Types

| Type       | SQLite Type | Description                             |
| ---------- | ----------- | --------------------------------------- |
| `string`   | `TEXT`      | Short text (max 500 chars default)      |
| `text`     | `TEXT`      | Long text (no length limit)             |
| `number`   | `REAL`      | Number (integer or float)               |
| `boolean`  | `INTEGER`   | Boolean (stored as 0 or 1)              |
| `datetime` | `TEXT`      | ISO 8601 datetime string                |
| `json`     | `TEXT`      | JSON object (stored as serialized text) |

## Field Options

| Option       | Type       | Description                                                         |
| ------------ | ---------- | ------------------------------------------------------------------- |
| `required`   | `boolean`  | Field must be present on create                                     |
| `default`    | `any`      | Default value if not provided                                       |
| `unique`     | `boolean`  | Unique constraint                                                   |
| `references` | `string`   | Foreign key reference; physical references are indexed automatically |
| `min`        | `number`   | Minimum value (number) or minimum length (string)                   |
| `max`        | `number`   | Maximum value (number) or maximum length (string)                   |
| `pattern`    | `string`   | Regex validation pattern                                            |
| `enum`       | `string[]` | Restrict to a set of allowed values                                 |
| `check`      | `string`   | Raw SQLite CHECK expression                                         |
| `onUpdate`   | `'now'`    | Automatically set to the current ISO 8601 timestamp on every update |

```typescript
schema: {
  email: { type: 'string', required: true, unique: true, pattern: '^[^@]+@[^@]+$' },
  role: { type: 'string', enum: ['admin', 'editor', 'viewer'], default: 'viewer' },
  score: { type: 'number', min: 0, max: 100 },
  profileId: { type: 'string', references: 'profiles' },
  lastActiveAt: { type: 'datetime', onUpdate: 'now' },
}
```

## Auto-Generated Fields

Every record automatically includes three server-managed fields:

| Field       | Type     | Behavior                                                                                                                                     |
| ----------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | `string` | UUID v7 (monotonic, sortable by creation time). Auto-generated if not provided; client can supply its own value for offline-first scenarios. |
| `createdAt` | `string` | ISO 8601 timestamp. Set once on creation. Server-enforced -- client-supplied values are ignored.                                             |
| `updatedAt` | `string` | ISO 8601 timestamp. Automatically updated on every write. Server-enforced.                                                                   |

These fields are injected automatically if not defined in the schema. You cannot override their types, but you can disable any of them by setting the field to `false`:

```typescript
tables: {
  events: {
    schema: {
      id: false,          // Disable auto-generated UUID
      createdAt: false,   // Disable auto-generated creation timestamp
      name: { type: 'string', required: true },
    },
  },
}
```

## Relationships and data isolation

Use a declared relationship such as `references: 'orders'` to relate records
in the primary database. Request related records with `expand`; both source
and target table Rules still apply.

For per-user or per-workspace data, store the owner or workspace ID on each
row and enforce membership in table Rules. A query filter supplied by the
client is not an access rule. Derive ownership in trusted code and do not
allow updates to move a record across an ownership boundary.

## Auth

Configure authentication providers and options:

```typescript
export default defineConfig({
  baseUrl: 'https://api.example.com',
  auth: {
    allowedOAuthProviders: ['google', 'github', 'apple', 'discord'],
    anonymousAuth: true,
    allowedRedirectUrls: [
      'https://app.example.com/auth/*',
      'https://app.example.com/settings/connections/callback',
    ],
  },
  captcha: true, // Provisions exact hostnames; release deploy stores TURNSTILE_SECRET
  // ...
});
```

Set `baseUrl` to the public origin where your FlareBase server is reachable. OAuth callbacks, email-action links, and runtime metadata use this as the canonical server URL.

OAuth provider credentials live in `flarebase.config.ts` under `auth.oauth`. In practice, most projects map environment variables into that config object at build time.

### Supported OAuth Providers

Google, GitHub, Apple, Discord, Microsoft, Facebook, Kakao, Naver, X (Twitter), Reddit, Line, Slack, Spotify, and Twitch -- 14 providers total. List only the ones you need in `auth.allowedOAuthProviders`.

### Options

| Option                   | Type       | Default | Description                                                                     |
| ------------------------ | ---------- | ------- | ------------------------------------------------------------------------------- |
| `emailAuth`              | `boolean`  | --      | Enable email/password authentication                                            |
| `anonymousAuth`          | `boolean`  | `false` | Enable anonymous authentication                                                 |
| `phoneAuth`              | `boolean`  | `false` | Enable phone/SMS OTP authentication                                             |
| `allowedOAuthProviders`  | `string[]` | `[]`    | List of enabled OAuth provider names                                             |
| `oauth`                  | `object`   | `--`    | Provider credentials keyed by provider name, plus `auth.oauth.oidc.{name}`       |
| `allowedRedirectUrls`    | `string[]` | `[]`    | Allowlist for OAuth and email-action app redirects; required for redirect overrides in release |
| `anonymousRetentionDays` | `number`   | `30`    | Days before inactive anonymous accounts are cleaned up                          |
| `cleanupOrphanData`      | `boolean`  | --      | Delete user DB (`user:{id}`) when a user is deleted                             |
| `captcha`                | `boolean \| object` | -- | Top-level Turnstile config. Use `true` for managed deploy or `{ siteKey, hostnames, failMode?, siteverifyTimeout? }`; inject the secret at runtime |

Use `allowedRedirectUrls` whenever your app passes request-specific redirect
targets for OAuth, magic link, password reset, or email change flows. Release
mode fails closed if the list is absent or empty and accepts only HTTPS
destinations matching an explicitly approved exact URL, HTTPS origin-wide
entry, or HTTPS path-prefix entry ending in `*`. Keep HTTP localhost entries in
development-only configuration; custom URL schemes are never accepted in
release. Mobile apps should use claimed HTTPS Universal Links or Android App
Links.

### Session

```typescript
auth: {
  session: {
    accessTokenTTL: '15m',
    refreshTokenTTL: '7d',
    maxActiveSessions: 5,  // 0 or omit = unlimited
    cookie: {
      enabled: true,
      name: 'my-app-refresh',
      legacyNames: [],
      sameSite: 'strict',
    },
  },
}
```

`cookie.sameSite` defaults to `'strict'`. The `'none'` option is accepted only
for HTTPS requests (or a trusted TLS-terminating proxy); cookie-auth requests
over insecure HTTP are rejected because browsers would discard the required
`Secure` cookie.

On HTTPS, the refresh cookie is named `__Host-{name}` and uses `Path=/`. On
plain-HTTP local development, it uses the configured base name with
`Path=/api/auth`. Release mode requires HTTPS for cookie transport.
The only exception is an HTTP `localhost`/`127.0.0.1`/`[::1]` request owned by
the CLI's explicit `local-development` runtime; deployed and self-hosted
release modes still fail closed, and `SameSite=None` always requires HTTPS.
`legacyNames` may temporarily list up to 16 former cookie base names after a
rename. They are deletion-only: FlareBase never accepts them for authentication.

### Magic Link

Passwordless email login via one-time link:

```typescript
auth: {
  magicLink: {
    enabled: true,
    autoCreate: true,   // Create account if email is not registered (default: true)
    tokenTTL: '15m',    // Token time-to-live (default: '15m')
  },
}
```

### Email OTP

Passwordless email code authentication:

```typescript
auth: {
  emailOtp: {
    enabled: true,
    autoCreate: true,   // Create account if email is not registered (default: true)
  },
}
```

### MFA (TOTP)

```typescript
auth: {
  mfa: { totp: true },
}
```

### Passkeys (WebAuthn)

```typescript
auth: {
  passkeys: {
    enabled: true,
    rpName: 'My App',
    rpID: 'example.com',
    origin: 'https://example.com',
  },
}
```

### Password Policy

Configure password strength requirements. The policy is enforced on sign-up, password change, and password reset.

```typescript
auth: {
  passwordPolicy: {
    minLength: 8,            // default: 8
    requireUppercase: false,  // require at least one uppercase letter
    requireLowercase: false,  // require at least one lowercase letter
    requireNumber: false,     // require at least one digit
    requireSpecial: false,    // require at least one special character
    checkLeaked: false,       // check against Have I Been Pwned (fail-open)
  }
}
```

| Option             | Type      | Default | Description                                                                                                                 |
| ------------------ | --------- | ------- | --------------------------------------------------------------------------------------------------------------------------- |
| `minLength`        | `number`  | `8`     | Minimum password length                                                                                                     |
| `requireUppercase` | `boolean` | `false` | Require at least one uppercase letter (A-Z)                                                                                 |
| `requireLowercase` | `boolean` | `false` | Require at least one lowercase letter (a-z)                                                                                 |
| `requireNumber`    | `boolean` | `false` | Require at least one digit (0-9)                                                                                            |
| `requireSpecial`   | `boolean` | `false` | Require at least one special character                                                                                      |
| `checkLeaked`      | `boolean` | `false` | Check against [Have I Been Pwned](https://haveibeenpwned.com/Passwords) using k-anonymity (fail-open with 3-second timeout) |

See [Password Policy](/docs/authentication/password-policy) for detailed documentation including HIBP privacy model and hash format support.

## Storage

:::info Prerequisite
<div className="docs-badge-row">
  <span className="docs-badge docs-badge--free">Free Plan</span>
  <span className="docs-badge docs-badge--setup">Billing Setup</span>
</div>

R2 includes 10 GB of free usage, but Cloudflare requires a separate R2 subscription / billing activation before first use: **R2 Object Storage → Get Started**. If your app doesn't need file storage, omit the `storage` section entirely.
:::

Configure R2-backed file storage buckets with per-bucket access rules:

```typescript
export default defineConfig({
  storage: {
    buckets: {
      avatars: {
        access: {
          read(auth, file) {
            return true;
          },
          write(auth, file) {
            return auth !== null;
          },
          delete(auth, file) {
            return auth !== null;
          },
        },
      },
      documents: {
        access: {
          read(auth, file) {
            return auth !== null;
          },
          write(auth, file) {
            return auth !== null;
          },
          delete(auth, file) {
            return auth !== null && auth.role === 'admin';
          },
        },
      },
    },
  },
  // ...
});
```

Storage access rules support `read`, `write`, and `delete` operations. Each rule is a function that receives `auth` (the authenticated user, or `null`) and `file` (file metadata). With `release: false`, buckets without access rules are accessible to everyone; with `release: true`, buckets without access rules deny all access.

Storage features include signed URLs (download and upload), multipart upload with resume support, and `$0` egress via R2.

## Room

Define server-authoritative real-time rooms with lifecycle hooks and state management:

```typescript
export default defineConfig({
  room: {
    maxPlayers: 10,
    access: {
      metadata: (auth) => !!auth,
      join: (auth) => !!auth,
      action: (auth) => !!auth,
    },
    handlers: {
      lifecycle: {
        onCreate(room) {
          room.setSharedState(() => ({ turn: 0, score: 0 }));
        },
        onJoin(sender, room) {
          if (sender.role === 'banned') {
            throw new Error('You are banned'); // Rejects the join
          }
          room.setPlayerState(sender.userId, () => ({ hp: 100 }));
        },
      },
      actions: {
        MOVE: (payload, room) => {
          room.setSharedState((s) => ({ ...s, position: payload }));
        },
      },
    },
  },
});
```

| Option              | Type                  | Default           | Description                                               |
| ------------------- | --------------------- | ----------------- | --------------------------------------------------------- |
| `maxPlayers`        | `number`              | `100`             | Max concurrent connections per room                       |
| `reconnectTimeout`  | `number` (ms)         | `30000`           | Grace period before `handlers.lifecycle.onLeave` fires. `0` = immediate |
| `maxStateSize`      | `number` (bytes)      | `1048576`         | Max combined state size (shared + all player states)      |
| `stateSaveInterval` | `number` (ms)         | `60000`           | Auto-save interval to DO Storage                          |
| `stateTTL`          | `number` (ms)         | `86400000`        | Time before persisted state is auto-deleted (24h default) |
| `rateLimit`         | `{ actions: number; signals?: number; admin?: number }` | `{ actions: 10 }` | Room WebSocket rate limits per second. Omitted scopes fall back to `actions`. |

**Lifecycle hooks:** `handlers.lifecycle.onCreate` → `handlers.lifecycle.onJoin` (throw to reject) → `handlers.actions[type]` → `handlers.lifecycle.onLeave` (reason: `'leave'` \| `'disconnect'` \| `'kicked'`) → `handlers.lifecycle.onDestroy`. Timer handlers live in `handlers.timers`.

In `release: true`, room `metadata`, `join`, and `action` are fail-closed unless you define `access.*` or explicitly opt in with `public.metadata`, `public.join`, or `public.action`.

See [Room Server Guide](/docs/room/server) for lifecycle hooks, state management, and [Room Access Rules](/docs/room/access-rules) for `handlers.lifecycle.onJoin` rejection patterns.

## Push Notifications

Configure Firebase Cloud Messaging for push notifications:

```typescript
export default defineConfig({
  push: {
    fcm: {
      projectId: 'my-firebase-project',
    },
    access: {
      send(auth, target) {
        return auth !== null;
      },
    },
    handlers: {
      hooks: {
        beforeSend: async (_auth, input) => input,
        afterSend: async (_auth, input, output) => {
          console.log(input.kind, output.sent);
        },
      },
    },
  },
});
```

The FCM service account JSON is set via the `PUSH_FCM_SERVICE_ACCOUNT` environment variable, not in the config file.

Push dispatch is server-only — Client SDKs can only register/unregister device tokens. Use `push.access.send` to gate delivery calls and `push.handlers.hooks.beforeSend/afterSend` to transform or observe outbound sends.

See [Push Configuration](/docs/push/configuration) for FCM setup, [Push Access Rules](/docs/push/access-rules) for the delivery gate, and [Push Hooks](/docs/push/hooks) for before/after send interception.

## Native Resources (KV and Vectorize)

Declare Cloudflare-native storage resources for use cases beyond built-in collections:

```typescript
export default defineConfig({
  kv: {
    cache: {
      binding: 'CACHE_KV',
      rules: {
        read(auth) {
          return auth !== null;
        },
        write(auth) {
          return auth !== null && auth.role === 'admin';
        },
      },
    },
  },
  vectorize: {
    embeddings: { dimensions: 1536, metric: 'cosine' },
  },
});
```

The primary database is not a native-resource SQL endpoint. Native resource APIs require a [Service Key](/docs/server/service-keys). See [Direct Control](/docs/server/native-resources) for setup guidance and [Native Resources API](/docs/api/native-resources) for raw HTTP endpoints.

## Email

Configure an email provider for verification emails, password resets, and magic links:

```typescript
export default defineConfig({
  email: {
    provider: 'resend', // 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'cloudflare'
    apiKey: 'RESEND_API_KEY',
    from: 'noreply@example.com',
    accountId: '...', // Cloudflare REST only
    binding: 'EMAIL', // Cloudflare Workers send_email binding only
    appName: 'My App',
    verifyUrl: 'https://app.com/auth/verify?token={token}',
    resetUrl: 'https://app.com/auth/reset?token={token}',
    magicLinkUrl: 'https://app.com/auth/magic-link?token={token}',
    emailChangeUrl: 'https://app.com/auth/verify-email-change?token={token}',
  },
});
```

These are default templates. The Web SDK and REST API can override them per request with `redirectUrl`.

For `provider: 'cloudflare'`, `binding` defaults to `EMAIL`. `flarebase deploy`
validates it as a JavaScript identifier and generates the corresponding
Cloudflare `[[send_email]]` binding. Email action URLs for a release belong in
this bundled config; local mock/action overrides such as
`FLAREBASE_EMAIL_API_URL` and `FLAREBASE_APP_WEB_*_URL` are rejected in hosted
release secrets and cannot replace a generated `release: true` config at
runtime. The same release boundary rejects local-only
`FLAREBASE_SMS_API_URL`, `FLAREBASE_INTERNAL_WORKER_URL`, and
`FLAREBASE_DEV_SIDECAR_PORT` overrides, since they can receive OTP payloads,
Service Keys, SQL, or internal signing credentials.

`flarebase dev` is the only exception: the CLI injects a compile-time
`FLAREBASE_LOCAL_DEV_BUILD` boolean and a `local-development` runtime mode, then
allows only its loopback sidecar port. The selector is rejected from env files,
the ambient shell, Worker vars/secrets, and every source Wrangler
`vars`/`define` form, so hosted configuration cannot impersonate that local
build boundary.

## SMS

Configure an SMS provider for phone OTP authentication:

```typescript
export default defineConfig({
  sms: {
    provider: 'twilio', // 'twilio' | 'messagebird' | 'vonage'
    accountSid: 'TWILIO_ACCOUNT_SID',
    authToken: 'TWILIO_AUTH_TOKEN',
    from: '+15551234567',
  },
});
```

Authentication delivery hooks live under `auth.handlers.email.onSend` and `auth.handlers.sms.onSend`.

## Authentication Context Hook

Inject request-scoped data into `auth.meta` before access rules are evaluated — useful for workspace roles, org memberships, and feature flags:

```typescript
export default defineConfig({
  auth: {
    handlers: {
      hooks: {
        enrich: async (auth) => ({
          workspaceRole: await lookupRole(auth.id),
        }),
      },
    },
  },
  database: {
    tables: {
      privateNotes: {
        schema: { ownerId: { type: 'string' }, body: { type: 'text' } },
        access: {
          read: (auth, row) => auth?.meta?.workspaceRole === 'member' && auth.id === row.ownerId,
        },
      },
    },
  },
});
```

The hook runs after JWT verification with a 50ms timeout. On error/timeout, `auth.meta` is set to `{}` (fail-safe). Configure it with `auth.handlers.hooks.enrich`. See [Authentication Context Hook](/docs/server/enrich-auth) for details.

## Service Keys

Server-side API keys that bypass access rules for backend operations:

These same Service Keys are consumed by all Admin SDKs.

```typescript
export default defineConfig({
  serviceKeys: {
    keys: [
      {
        kid: 'backend',
        tier: 'root',
        scopes: ['*'],
        secretSource: 'dashboard',
        secretRef: 'SERVICE_KEY_BACKEND',
      },
    ],
  },
});
```

For admin recovery and other internal root-tier operations, keep one unconstrained root key that points at the canonical `SERVICE_KEY` secret:

```typescript
{
  kid: 'root',
  tier: 'root',
  scopes: ['*'],
  secretSource: 'dashboard',
  secretRef: 'SERVICE_KEY',
}
```

| Tier     | Description                                                      |
| -------- | ---------------------------------------------------------------- |
| `root`   | Full access — bypasses all rules and scopes                      |
| `scoped` | Restricted to listed scopes only (e.g., `db:table:events:write`) |

See [Service Keys](/docs/server/service-keys) for scoped keys, constraints, and key rotation.

## Rate Limiting

Control request rates per group. Each group has a default that you can override:

```typescript
export default defineConfig({
  rateLimiting: {
    db: {
      requests: 200,
      window: '60s',
      binding: { limit: 250, period: 60, namespaceId: '2002' },
    },
    storage: { requests: 50, window: '60s' },
    functions: { requests: 50, window: '60s' },
    auth: { requests: 30, window: '60s' },
    authSignin: { requests: 10, window: '1m' },
    authSignup: { requests: 10, window: '60s' },
    events: { requests: 100, window: '60s' },
  },
  // ...
});
```

`binding` is optional. Use it when you also want `flarebase dev` and `flarebase deploy` to generate matching Cloudflare Rate Limiting Bindings for a built-in group.

Treat these values as **abuse-protection knobs**, not billing or hard quota settings.

### Default Limits

| Group        | Default          | Key   | Description                    |
| ------------ | ---------------- | ----- | ------------------------------ |
| `global`     | 10,000,000 / 60s | IP    | API/control safety net         |
| `db`         | 100 / 60s        | IP    | Database operations            |
| `storage`    | 50 / 60s         | IP    | File uploads/downloads         |
| `functions`  | 50 / 60s         | IP    | Function invocations           |
| `auth`       | 30 / 60s         | IP    | All auth endpoints             |
| `authSignin` | 10 / 1m          | email | Sign-in brute force protection |
| `authSignup` | 10 / 60s         | IP    | Sign-up spam protection        |
| `events`     | 100 / 60s        | IP    | Analytics/event ingestion      |

Exceeding a limit returns `429 Too Many Requests` with a `Retry-After` header.

## CORS

Configure Cross-Origin Resource Sharing:

```typescript
export default defineConfig({
  cors: {
    origin: ['https://my-app.com', 'https://*.my-app.com'],
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    credentials: true,
  },
  // ...
});
```

| Option        | Type                 | Default                              | Description                                                            |
| ------------- | -------------------- | ------------------------------------ | ---------------------------------------------------------------------- |
| `origin`      | `string \| string[]` | `'*'`                                | Allowed origins. Supports wildcard subdomains (e.g., `*.example.com`). |
| `methods`     | `string[]`           | `['GET', 'POST', 'PATCH', 'DELETE']` | Allowed HTTP methods.                                                  |
| `credentials` | `boolean`            | `false`                              | Whether to include credentials. Cannot be `true` when origin is `'*'`. |

When `origin` is not set, the default is `'*'` (all origins) for development convenience. For production, always specify explicit origins.

## App Functions

Configure scheduled function timeouts:

```typescript
export default defineConfig({
  functions: {
    scheduleFunctionTimeout: '30s',
  },
  cloudflare: {
    extraCrons: ['15 * * * *'],
  },
});
```

Blocking auth and storage hooks use a fixed 5-second timeout and are not configurable.

`cloudflare.extraCrons` adds raw Wrangler cron triggers on top of FlareBase-managed schedule function crons and the built-in cleanup cron. Use it only when you need additional `scheduled()` wake-ups that are not tied to a specific App Function.

FlareBase treats the managed cron set as the source of truth during `deploy`. In practice, that means `wrangler.toml`'s `[triggers]` section is replaced from config at deploy time rather than merged manually.

`cloudflare.extraCrons` does not bind a cron to a specific App Function. It only causes Cloudflare to invoke the Worker's `scheduled()` handler at those times, so any extra behavior must be handled inside your scheduled runtime logic.

App Functions are defined in the `functions/` directory, not in the config file. See [App Functions](/docs/functions) for details.

## Plugins

Add first-party or community plugins:

```typescript
import { stripePlugin } from '@flarebase/plugin-stripe';

export default defineConfig({
  plugins: [stripePlugin({ secretKey: process.env.STRIPE_SECRET_KEY! })],
});
```

Plugins can register tables, functions, and authentication hooks. Business tables and HTTP functions share the application namespace; duplicate names are rejected. Scheduled plugin identities remain separate for delivery.

`definePlugin()` also injects the current public `pluginApiVersion` automatically, so deploy can reject plugins built against an incompatible plugin contract.

Plugins can also expose serializable `manifest` metadata from `definePlugin()` for CLI/docs tooling:

- `description`
- `docsUrl`
- `configTemplate`

## Next Steps

- [**Deployment**](./deployment) -- Deploy your project
- [**Access Rules**](../server/access-rules) -- Overview of all access rules across features
- [**Database Client SDK**](../database/client-sdk) -- Start building with the database API
- [**Config Reference**](../server/config-reference) -- Full config option reference
