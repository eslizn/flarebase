---
sidebar_position: 3
sidebar_label: Authentication Context Hook
---

# Authentication Context Hook

Use `auth.handlers.hooks.enrich` to inject request-scoped data into `auth.meta` before access checks run.

This is the right place for data such as:

- workspace membership
- organization role
- feature flags
- request-scoped tenancy metadata

## Configuration

```typescript
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  auth: {
    handlers: {
      hooks: {
        enrich: async (auth, request) => {
          const membership = await lookupMembership(auth.id, request);
          return {
            workspaceId: membership?.workspaceId,
            workspaceRole: membership?.role,
            requestPath: new URL(request.url).pathname,
          };
        },
      },
    },
  },

  database: {
    tables: {
      docs: {
        schema: { workspaceId: { type: 'string' }, title: { type: 'string' } },
        access: {
          read(auth, row) {
            return auth?.meta?.workspaceId === row.workspaceId
              && (auth?.meta?.workspaceRole === 'member' || auth?.meta?.workspaceRole === 'admin');
          },
        },
      },
    },
  },
});
```

## Execution Order

```text
Request -> JWT verification -> auth.handlers.hooks.enrich() -> auth.meta merge -> access evaluation
```

## Signature

```typescript
type AuthEnrichHook = (
  auth: AuthContext,
  request: Request,
) => Promise<Record<string, unknown>> | Record<string, unknown>;
```

## Behavior

- Runs only for authenticated requests.
- Timeout is `50ms`.
- On error or timeout, `auth.meta` becomes `{}`.
- Access logic should treat missing `meta` as deny-by-default.

## Where `auth.meta` is available

- business table `access`
- storage bucket `access`
- database Live table reads
- room `access`

## Example: Rooms

```typescript
export default defineConfig({
  auth: {
    handlers: {
      hooks: {
        enrich: async (auth) => ({
          workspaceId: await lookupWorkspace(auth.id),
        }),
      },
    },
  },
  room: {
    access: {
      join(auth) {
        return Boolean(auth?.meta?.workspaceId);
      },
    },
  },
});
```

## See Also

- [Access Rules](/docs/server/access-rules)
- [Room Access Rules](/docs/room/access-rules)
- [Config Reference](/docs/server/config-reference)
