---
sidebar_position: 8
---

# Direct Control

Declare and use Cloudflare-native KV and Vectorize resources directly from your FlareBase project. These are user-defined resources, completely isolated from FlareBase's internal bindings.

> For endpoint details, see the [Native Resources API Reference](/docs/api/native-resources).

## Overview

Direct Control lets you declare Cloudflare-native resources in `flarebase.config.ts` and access them from the Admin SDK, [App Functions](/docs/functions/context-api), or the centralized [Native Resources API reference](/docs/api/native-resources) when you need raw HTTP access. It is the right fit when you want lower-level control than FlareBase's built-in database, storage, and room abstractions.

| Resource | What It Is | Best For | Docs |
|----------|-----------|----------|------|
| **KV** | Global key-value store | Caching, sessions, feature flags | [Overview](/docs/server/native-resources/kv) |
| **Vectorize** | Vector search index | Semantic search, RAG, recommendations | [Overview](/docs/server/native-resources/vectorize) |

Direct-control resources are not accessible from client SDKs. External HTTP and Admin SDK access require a [Service Key](/docs/server/service-keys) (`X-FlareBase-Service-Key` header).

:::info Language Coverage
KV and Vectorize are available from all Admin SDKs.
:::

## How It Is Organized

- Start with [KV](/docs/server/native-resources/kv) or [Vectorize](/docs/server/native-resources/vectorize) depending on the resource you want to use.
- Each resource is split into three focused pages: overview, Admin SDK, and limits & pricing.
- HTTP endpoint details live in the centralized [Native Resources API reference](/docs/api/native-resources) instead of being repeated in each resource section.
- R2 remains documented under [Storage](/docs/storage) because FlareBase Storage already wraps the file workflow around it.

## Auto-Provisioning

When you run `npm run flarebase -- deploy`, FlareBase automatically creates any declared resources that do not already exist:

- **KV**: `wrangler kv namespace create`
- **Vectorize**: creates an index with the specified dimensions and metric

Re-deploys are safe. Existing resources are reused without modification.

A temporary `wrangler.toml` is generated with the required bindings during deployment. Your source `wrangler.toml` is never modified.

## Internal vs. User Resources

The deployment's primary D1 database (`DB`) is not available through Direct Control. Use the table APIs for application data.

User-defined direct-control resources are completely separate Wrangler bindings. There is no way to access internal resources through the direct-control APIs, and no risk of collision.

## Access from App Functions

Inside [App Functions](/docs/functions/context-api), direct-control resources are available through `context.admin`. For example, given an existing embedding:

```typescript
const results = await admin.vector('embeddings').search(embedding, { topK: 10 });
await admin.kv('cache').set('recommendations', JSON.stringify(results), { ttl: 600 });
```

See [context.admin.kv()](/docs/functions/context-api#contextadminkvnamespace) and [context.admin.vector()](/docs/functions/context-api#contextadminvectorindex) for function-specific examples.

## Security

- **Allowlist**: Only resources declared in `flarebase.config.ts` are accessible. Requests to undeclared names return **404**.
- **Service Key required**: All direct-control routes require a valid Service Key. Missing key returns **403**, invalid key returns **401**.
- **Scoped keys**: Use [scoped Service Keys](/docs/server/service-keys#scoped-key-example) for fine-grained access control such as `kv:namespace:cache:read` or `vectorize:index:embeddings:query`.
- **Isolation**: User-defined resources are completely separate from FlareBase's internal KV and D1 bindings.

## Environment Compatibility

| Resource | Edge | Docker | Node.js (`flarebase dev`) |
|----------|------|--------|--------------------------|
| **KV** | Native | Miniflare emulation | Miniflare emulation |
| **Vectorize** | Native | FlareBase stub fallback | FlareBase stub fallback |

:::info Local Development
Cloudflare does not provide a local Vectorize simulation. Wrangler can connect Vectorize to remote resources during local development, while FlareBase currently falls back to stub responses when the Vectorize binding is unavailable in local or Docker environments.
:::
