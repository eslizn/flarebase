---
sidebar_position: 0
slug: /sdks
---

# SDK Overview

FlareBase ships JavaScript and TypeScript SDKs for Web, Node.js, and React Native through a single `@eslizn/flarebase` GitHub Packages release.

## Install from GitHub Packages

Configure `@eslizn:registry=https://npm.pkg.github.com` in the project `.npmrc` (and authenticate via `~/.npmrc` `//npm.pkg.github.com/:_authToken=...` with `read:packages`), then install `@eslizn/flarebase`:

```ini title=".npmrc"
@eslizn:registry=https://npm.pkg.github.com
```

```json
{
  "dependencies": {
    "@eslizn/flarebase": "canary"
  }
}
```

Run `npm install` and commit the resulting `package-lock.json`. See the [Quickstart](/docs/getting-started/quickstart) to initialize a backend.

## Choose an entry point

| Entry point | Use |
| --- | --- |
| `@eslizn/flarebase/web` | Browser apps with user sessions and access rules |
| `@eslizn/flarebase/react-native` | React Native apps with platform-specific storage and auth integration |
| `@eslizn/flarebase/ssr` | Server-side rendering with cookie-backed user sessions |
| `@eslizn/flarebase/admin` | Trusted Node.js services and scripts using a Service Key |
| `@eslizn/flarebase/core` | Low-level HTTP client and shared types |
| `@eslizn/flarebase/auth-ui-react` | React auth components and optional `@eslizn/flarebase/auth-ui-react/styles.css` |

### Web

```typescript
import { createClient } from '@eslizn/flarebase/web';

const client = createClient('http://localhost:8787');
```

### Node.js Admin

```typescript
import { createAdminClient } from '@eslizn/flarebase/admin';

const admin = createAdminClient(process.env.FLAREBASE_URL!, {
  serviceKey: process.env.FLAREBASE_SERVICE_KEY!,
});
```

Store Service Keys on trusted servers. Use the [SSR entry point](/docs/sdks/nextjs) when the backend should act as the current user and enforce access rules.

### React Native

Provide ordinary async storage for non-secret caches and secure storage backed by Keychain or Keystore. Install the platform adapters used in the example in your app.

```typescript
import 'react-native-get-random-values';
import { createClient } from '@eslizn/flarebase/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';

const secureStorage = {
  async getItem(key: string) {
    const value = await Keychain.getGenericPassword({ service: key });
    return value ? value.password : null;
  },
  async setItem(key: string, value: string) {
    await Keychain.setGenericPassword('flarebase', value, { service: key });
  },
  async removeItem(key: string) {
    await Keychain.resetGenericPassword({ service: key });
  },
};

const client = createClient('https://your-project.flarebase.example', {
  storage: AsyncStorage,
  secureStorage,
});
```

`secureStorage` is required unless the app explicitly enables the
local-development-only insecure-storage escape hatch. See the package README
for claimed HTTPS OAuth callbacks and cold-start handling.

## Next steps

- [Client and Admin permissions](/docs/sdks/client-vs-server)
- [SDK Layer Matrix](/docs/sdks/layer-matrix)
- [SDK Verification Matrix](/docs/sdks/verification-matrix)
