<p align="center">
  <a href="https://github.com/eslizn/flarebase">
    <img src="https://raw.githubusercontent.com/flarebase/flarebase/main/docs/static/img/logo-icon.svg" alt="FlareBase Logo" width="72" />
  </a>
</p>

<h1 align="center">@flarebase/core</h1>

<p align="center">
  <b>Shared building blocks for FlareBase SDKs</b><br>
  HTTP transport, query builders, storage helpers, field ops, functions, errors, and generated API layers
</p>

<p align="center">
  <a href="https://github.com/eslizn/flarebase/blob/master/README.md"><img src="https://img.shields.io/npm/v/%40flarebase%2Fcore?color=brightgreen" alt="npm"></a>&nbsp;
  <a href="../../../../../docs/docs/sdks/overview.md"><img src="https://img.shields.io/badge/docs-sdks-blue" alt="Docs"></a>&nbsp;
  <a href="https://github.com/eslizn/flarebase/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  Library authors · wrappers · internal tooling · custom runtimes
</p>

---

`@flarebase/core` is the low-level foundation used by the public FlareBase SDKs.

Use it when you are:

- building a custom runtime wrapper on top of FlareBase
- reusing the query builder, storage layer, or HTTP transport in internal tooling
- implementing environment-specific SDK surfaces that should not depend on the browser or admin entry points

If you are building an application, you usually want a higher-level package instead:

- [`@flarebase/web`](https://github.com/eslizn/flarebase/blob/master/README.md) for browser apps
- [`@flarebase/admin`](https://github.com/eslizn/flarebase/blob/master/README.md) for trusted server-side code
- [`@flarebase/react-native`](https://github.com/eslizn/flarebase/blob/master/README.md) for React Native apps

FlareBase is the open-source edge-native BaaS that runs on Edge, Docker, and Node.js.

This package is one part of the wider FlareBase platform. For the full platform, CLI, Admin Dashboard, server runtime, docs, and all public SDKs, see the main repository: [flarebase/flarebase](https://github.com/eslizn/flarebase).

## Documentation Map

Use this README for the package boundary and shared primitives, then jump into the runtime docs:

- [SDK Overview](../../../../../docs/docs/sdks/overview.md)
  Public package matrix and install entry points
- [Client SDK](../../../../../docs/docs/database/client-sdk.md)
  Higher-level browser query patterns built on these primitives
- [Admin SDK Reference](../../../../../docs/docs/admin-sdk/reference.md)
  Trusted-server APIs that reuse the same transport and storage layers
- [Database Admin SDK](../../../../../docs/docs/database/admin-sdk.md)
  Query, pagination, batch writes, and raw SQL context
- [Storage](../../../../../docs/docs/storage/upload-download.md)
  Upload, download, metadata, and signed URL flows

## For AI Coding Assistants

This package ships with an `llms.txt` file for AI-assisted development.

Use it when you want an agent or code assistant to:

- stay on the low-level `@flarebase/core` surface instead of assuming browser or admin entry points
- use the real `HttpClient`, `DbRef`, `TableRef`, and `StorageClient` APIs
- keep custom wrappers aligned with the generated FlareBase transports

You can find it:

- in this package after install: `node_modules/@flarebase/core/llms.txt`
- in the repository: [llms.txt](https://github.com/eslizn/flarebase/blob/master/packages/sdk/js/packages/core/llms.txt)

## Installation

```bash
npm install # after declaring the pinned FlareBase Git dependencyntextManager,
  DbRef,
  FunctionsClient,
  HttpClient,
  StorageClient,
} from 'flarebase/core';

const contextManager = new ContextManager();
const http = new HttpClient({
  baseUrl: 'https://your-project.flarebase.example',
  contextManager,
});

const db = new DbRef('app', undefined, http);
const posts = await db
  .table<{ id: string; title: string; metadata: Record<string, unknown> }>('posts')
  .select('id', 'title')
  .limit(10)
  .getList();

const storage = new StorageClient(http);
const bucket = storage.bucket('avatars');
const url = bucket.getUrl('user-1.jpg');

const functions = new FunctionsClient(http);
const health = await functions.get('health');
const archive = await functions.callRaw('reports/archive', {
  method: 'POST',
  body: { reportId: 'report-1' },
});

console.log(posts.items, url, health, archive.headers.get('content-type'));
```

## Core API

These are the main primitives exported by `@flarebase/core`:

- `HttpClient`
  Shared authenticated transport with token refresh and service-key support
- `DbRef`, `TableRef`, `DocRef`
  Low-level database query builders and CRUD surfaces
- `StorageClient`, `StorageBucket`
  Shared storage bucket primitives
- `FunctionsClient`
  Function invocation helper
- `increment`, `deleteField`
  Field operation helpers
- `ContextManager`
  Shared request/user context container
- `FlareBaseError`
  Common SDK error type

## Choose The Right Package

| Package | Use it for |
| --- | --- |
| `@flarebase/core` | Custom wrappers, low-level integrations, shared SDK primitives |
| `@flarebase/web` | Browser and untrusted client apps |
| `@flarebase/react-native` | React Native apps |
| `@flarebase/admin` | Trusted server-side code with admin access |

## License

MIT
