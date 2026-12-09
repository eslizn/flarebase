---
sidebar_position: 0
slug: /sdks
---

# SDK 概览

FlareBase 通过一次 `@eslizn/flarebase` GitHub Packages 发布，提供面向 Web、Node.js 和 React Native 的 JavaScript 与 TypeScript SDK。

## 从 GitHub Packages 安装

在项目 `.npmrc` 中配置 `@eslizn:registry=https://npm.pkg.github.com`（并在 `~/.npmrc` 用 `//npm.pkg.github.com/:_authToken=...` 和 `read:packages` 完成认证），然后安装 `@eslizn/flarebase`：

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

运行 `npm install`，并提交生成的 `package-lock.json`。初始化后端见 [快速开始](/docs/getting-started/quickstart)。

## 选择入口

| 入口 | 用途 |
| --- | --- |
| `@eslizn/flarebase/web` | 带用户会话和访问规则的浏览器应用 |
| `@eslizn/flarebase/react-native` | 使用平台存储和认证集成的 React Native 应用 |
| `@eslizn/flarebase/ssr` | 使用 Cookie 会话的服务端渲染 |
| `@eslizn/flarebase/admin` | 使用 Service Key 的受信任 Node.js 服务和脚本 |
| `@eslizn/flarebase/core` | 底层 HTTP 客户端和共享类型 |
| `@eslizn/flarebase/auth-ui-react` | React 认证组件，以及可选的 `@eslizn/flarebase/auth-ui-react/styles.css` |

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

把 Service Key 放在受信任的服务器上。后端要代表当前用户行事并执行访问规则时，使用 [SSR 入口](/docs/sdks/nextjs)。

### React Native

为非机密缓存提供普通的异步存储，并用 Keychain 或 Keystore 提供安全存储。把示例中的平台适配器安装到应用里。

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

除非应用显式打开仅供本地开发的不安全存储开关，否则必须提供 `secureStorage`。已声明的 HTTPS OAuth 回调和冷启动处理见包的 README。

## 下一步

- [客户端与 Admin 权限](/docs/sdks/client-vs-server)
- [SDK 分层矩阵](/docs/sdks/layer-matrix)
- [SDK 验证矩阵](/docs/sdks/verification-matrix)
