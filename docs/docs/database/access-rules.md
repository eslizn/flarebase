---
sidebar_position: 7
---

# Access Rules

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Define who can read, create, update, and delete your data. Rules are TypeScript functions that return `true` (allow) or `false` (deny).

The client table API evaluates rules for the requested operation. Trusted
server code and requests authenticated with a Service Key can bypass row
rules, but scoped keys are still limited to their granted tables and
operations. No credentials make internal tables available through the table API.

## Quick Start

```typescript
// flarebase.config.ts
export default defineConfig({
  release: true,
  database: {
    tables: {
      posts: {
        schema: {
          title: { type: 'text' },
          body: { type: 'text' },
          authorId: { type: 'string' },
        },
        access: {
          read: true,
          insert: (auth) => auth !== null,
          update: (auth, row) => auth !== null && auth.id === row.authorId,
          delete: (auth, row) => auth !== null && auth.id === row.authorId,
        },
        handlers: {
          hooks: {
            beforeInsert(auth) {
              if (!auth) throw new Error('Sign in to create a post.');
              return { authorId: auth.id };
            },
            beforeUpdate(_auth, previous) {
              return { authorId: previous.authorId };
            },
          },
        },
      },
    },
  },
});
```

Each rule function receives `auth` (the current user) and optionally `row` (the target record), and returns a boolean. Rule functions can also be `async` and return `Promise<boolean>` for cases that require asynchronous checks.

### Default Policy

| Rule | Result |
|------|--------|
| Missing rule with `release: true` | Deny the corresponding client operation |
| Missing rule with `release: false` | Allow the corresponding client operation on configured tables |
| Returns `true` | Allow |
| Returns `false` | Deny |

:::tip Test the Deployed Policy Locally
Set `release: true` before a public deployment and use the same policy for
local authorization tests. This setting does not select an environment or
change how startup variables are loaded.

```typescript
export default defineConfig({
  release: true,   // Enforce deny-by-default
  database: { tables: { /* ... */ } },
});
```
:::

---

## Examples

The snippets below focus on rules. For any owner-based rule, set the owner
from the authenticated user and preserve it on ordinary updates, as in the
complete example above. Checking only that a caller is signed in does not
prevent them from supplying someone else's owner ID.

### Blog — public read, only the author can edit/delete

```typescript
// Anyone can read posts, only logged-in users can create,
// and only the original author can update or delete their own posts.
posts: {
  schema: {
    title: { type: 'text' },
    body: { type: 'text' },
    authorId: { type: 'text' },
  },
  access: {
    read(auth, row) {
      return true
    },
    insert(auth) {
      return auth !== null
    },
    update(auth, row) {
      return auth !== null && auth.id === row.authorId
    },
    delete(auth, row) {
      return auth !== null && auth.id === row.authorId
    },
  },
},
```

### Comments — author or admin can delete

```typescript
// Anyone can read comments, logged-in users can post,
// but only the comment author or an admin can delete.
comments: {
  schema: {
    text: { type: 'text' },
    authorId: { type: 'text' },
    postId: { type: 'text' },
  },
  access: {
    read(auth, row) {
      return true
    },
    insert(auth) {
      return auth !== null
    },
    update(auth, row) {
      return auth !== null && auth.id === row.authorId
    },
    delete(auth, row) {
      return auth !== null && (auth.id === row.authorId || auth.role === 'admin')
    },
  },
},
```

### Private notes — owner only

See [Data Isolation & Multi-tenancy](/docs/why-flarebase/data-isolation) for
private per-user notes and guidance on workspace membership.

### Role-based — admin and editor

```typescript
// Anyone can read. Only admins and editors can create/update.
// Only admins can delete.
articles: {
  schema: {
    title: { type: 'text' },
    content: { type: 'text' },
    category: { type: 'text' },
  },
  access: {
    read(auth, row) {
      return true
    },
    insert(auth) {
      return auth !== null && ['admin', 'editor'].includes(auth.role)
    },
    update(auth, row) {
      return auth !== null && ['admin', 'editor'].includes(auth.role)
    },
    delete(auth, row) {
      return auth !== null && auth.role === 'admin'
    },
  },
},
```

### Subscription-based — using custom claims

```typescript
// Only pro and enterprise users can read premium content.
// Only paid users can create. Author can edit/delete their own.
premium_content: {
  schema: {
    title: { type: 'text' },
    body: { type: 'text' },
    authorId: { type: 'text' },
  },
  access: {
    read(auth, row) {
      return auth !== null && ['pro', 'enterprise'].includes(auth.custom.plan)
    },
    insert(auth) {
      return auth !== null && auth.custom.plan !== 'free'
    },
    update(auth, row) {
      return auth !== null && auth.id === row.authorId
    },
    delete(auth, row) {
      return auth !== null && auth.id === row.authorId
    },
  },
},
```

---

## Reference

### Operations

| Operation | When | `row` argument? |
|-----------|------|-----------------|
| `read` | Query or get records | Yes (per-row validation) |
| `insert` | Insert a new record | No |
| `update` | Update an existing record | Yes (current record) |
| `delete` | Delete a record | Yes (current record) |

Single writes are authorized before committing. A rejected operation returns
`403`. Updates and deletes also ensure the stored record still matches the
row used to authorize the write. In a mixed batch, a denied operation rejects
the batch; in a batch by filter, denied rows are skipped without reporting
their identities or count.

Read rules apply to each candidate row. See [Read Rule Enforcement](#read-rule-enforcement)
for how this affects single reads and collections.

### Function Arguments

| Argument | Type | Description | Available in |
|----------|------|-------------|--------------|
| `auth` | `AuthContext \| null` | Current user (`null` if unauthenticated). Properties: `id`, `email`, `role`, `isAnonymous`, `custom`, `memberships`, `meta` | All operations |
| `row` | `Record<string, unknown>` | The target record being accessed | `read`, `update`, `delete` |

:::tip Native TypeScript
Since rules are plain TypeScript functions, all JavaScript operators (`===`, `!==`, `&&`, `||`, `!`, ternary, `includes()`, etc.) are available — no custom DSL needed.
:::

### Null Safety

Since `auth` can be `null` (unauthenticated request), always check before accessing properties:

```typescript
// Good: null check before property access
read(auth, row) {
  return auth !== null && auth.id === row.authorId
},

// Bad: will throw if auth is null
read(auth, row) {
  return auth.id === row.authorId
},
```

### Read Rule Enforcement

A table-wide deny rejects the request. For a permitted list, search, or count,
row rules exclude denied records before pagination and totals, without
disclosing which matched records were excluded. A direct read checks the
requested record. A related record in an expansion is checked against the
target table's read permission; an unreadable reference is returned as
`null`.

Narrow queries with filters and indexes for performance, not for protection.
If the server cannot compute an exact authorized result within the rule
evaluation budget, it returns `503` and asks the caller to narrow the query
instead of returning a partial count.

### Service Key Bypass

A Service Key can bypass row rules for server-to-server table operations
within its scopes. For example, `db:table:posts:read` allows reads on posts, not
writes or reads from another table:

```typescript
import { createAdminClient } from '@eslizn/flarebase/admin';

const admin = createAdminClient('https://api.example.com', {
  serviceKey: process.env.FLAREBASE_SERVICE_KEY,  // Server-side only!
});
// Only the table operations granted by this key are allowed.
```

See [Service Keys](/docs/server/service-keys) for configuration and scoped keys.

---

:::info See Also
- [Access Rules Reference](/docs/server/access-rules) — Full reference including Storage Rules
- [Security Model](/docs/architecture/security-model) — Architecture-level security overview
- [Service Keys](/docs/server/service-keys) — Server-side rule bypass
:::
