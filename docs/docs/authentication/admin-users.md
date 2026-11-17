---
sidebar_position: 17
---


# Admin User Management

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Server-side user management via the Service Key. These operations bypass access rules.

:::info
Admin Auth is available in all Admin SDKs. See [Admin SDK](../sdks/client-vs-server) for details.
:::

## Setup

```typescript
import { createAdminClient } from 'flarebase/admin';

const admin = createAdminClient('https://my-app.flarebase.example', {
  serviceKey: process.env.FLAREBASE_SERVICE_KEY,
});
```

:::warning
Never use the Service Key in client-side code. It has full admin access to your backend.
:::

## Operational Notes

- Initial admin bootstrap is a one-time operation. Outside the local `npm run flarebase -- dev` workflow, use `npm run flarebase -- admin bootstrap` or the guided `deploy` / `docker run` flow instead of relying on a browser setup page.
- To change an admin password later, use the dashboard settings page or `npm run flarebase -- admin reset-password`.
- To move an admin account to a new email, add a new admin with the new email first, confirm that it can sign in, then remove the old admin. This avoids locking yourself out during the transition.

## Operations

```typescript
// List users
const users = await admin.auth.listUsers({ limit: 50 });

// Get user
const user = await admin.auth.getUser('user-id');

// Create user (server-side)
const newUser = await admin.auth.createUser({
  email: 'admin@example.com',
  password: 'securePassword',
  displayName: 'Admin User',
  role: 'admin',
});

// Update user
await admin.auth.updateUser('user-id', {
  displayName: 'New Name',
  role: 'moderator',
});

// Delete user
await admin.auth.deleteUser('user-id');

// Set custom claims (included in JWT)
await admin.auth.setCustomClaims('user-id', {
  plan: 'pro',
  features: ['analytics', 'export'],
});

// Revoke all sessions (force re-login)
await admin.auth.revokeAllSessions('user-id');
```

## Custom Claims

Claims set via `setCustomClaims()` are included in the user's JWT under the `custom` namespace:

```json
{
  "sub": "user-id",
  "iss": "flarebase:user",
  "exp": 1234567890,
  "custom": {
    "plan": "pro",
    "features": ["analytics", "export"]
  }
}
```

Access in access rules: `read(auth) { return auth?.custom?.plan === 'pro' }`

## REST API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/auth/admin/users` | `GET` | List users |
| `/api/auth/admin/users/:id` | `GET` | Get user |
| `/api/auth/admin/users` | `POST` | Create user |
| `/api/auth/admin/users/:id` | `PATCH` | Update user |
| `/api/auth/admin/users/:id` | `DELETE` | Delete user |
| `/api/auth/admin/users/:id/claims` | `PUT` | Set custom claims |
| `/api/auth/admin/users/:id/revoke` | `POST` | Revoke sessions |

All endpoints require the `X-FlareBase-Service-Key` header.
