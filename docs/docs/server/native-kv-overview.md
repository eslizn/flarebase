---
slug: /server/native-resources/kv
sidebar_position: 12
---

# KV

Cloudflare KV is a globally distributed key-value store that works well for caching, session data, feature flags, and lightweight configuration.

Use KV when you need fast key lookups, optional TTLs, and global distribution without relational querying.

:::caution Consistency
Workers KV is eventually consistent. Writes are usually visible first in the region where they were made and can take up to 60 seconds or more to appear in other regions. Writes to the same key are also limited to 1 per second.
:::

If you need atomic updates, hot counters, or transactional state, use Durable Objects instead of KV.

## Config

```typescript title="flarebase.config.ts"
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  kv: {
    cache: { binding: 'CACHE_KV' },
    sessions: { binding: 'SESSIONS_KV' },
  },
});
```

This declares two KV namespaces, `cache` and `sessions`, each with an explicit Wrangler binding name.

For local Wrangler/Miniflare, declare the matching `[[kv_namespaces]]` bindings in the project's Wrangler config so Miniflare can create local namespaces. For [standalone workerd](/docs/getting-started/workerd-self-host), add those names to the template's `kv_namespaces`. Hosted deployment provisions or verifies Cloudflare namespaces; neither local store uses the hosted namespace data.

## HTTP Authorization

The KV HTTP API accepts only configured application namespaces. It requires a
Service Key with the namespace's read scope for `get` and `list`, or write scope
for `set` and `delete`. See [Service Keys](/docs/server/service-keys) for scopes
such as `kv:namespace:cache:read` and `kv:namespace:cache:write`.

The internal `KV` binding is not available through this API, even if a project
gives it an alias. Use a separate binding for application data.

## Next Steps

- Use the [KV Admin SDK](/docs/server/native-resources/kv/admin-sdk) if you are calling KV from a backend service.
- Review [KV limits & pricing](/docs/server/native-resources/kv/limits-pricing) before using it for anything stateful.
- Use the [Native Resources API reference](/docs/api/native-resources#kv) if you need raw HTTP access.
- Use [context.admin.kv()](/docs/functions/context-api#contextadminkvnamespace) inside App Functions.
