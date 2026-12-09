---
sidebar_position: 1
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# 快速开始

五分钟内把 FlareBase 跑起来。

## 1. 安装并启动

从 [GitHub Packages](https://github.com/eslizn/flarebase/packages) 安装 `@eslizn/flarebase`。需要 Node.js 26+，在项目 `.npmrc` 中设置 `@eslizn:registry=https://npm.pkg.github.com`，并在 `~/.npmrc` 配置带 `read:packages` 的 GitHub 令牌（`//npm.pkg.github.com/:_authToken=...`）。不要安装源码分支 `master`，也不要安装公共 npm 上未授权的 `flarebase` 包。做 Cloudflare 开发或部署时，再安装固定版本的 Wrangler；只使用 SDK 的项目不需要它。

```ini title=".npmrc"
@eslizn:registry=https://npm.pkg.github.com
```

```json
{
  "dependencies": {
    "@eslizn/flarebase": "canary"
  },
  "devDependencies": {
    "wrangler": "4.172.1"
  }
}
```

```bash
npm install
node --input-type=module -e 'import { run } from "@eslizn/flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
cp .env.example .env.local
npm run dev -- --env-file .env.local
```

初始化会写入 `flarebase.config.ts`、一个示例函数、一份不含凭据的 `.env.example`，以及 npm 脚本。`.env.local` 这个名字由你决定，不是 CLI 的默认值；`dev` 会在所选的私有文件里补齐缺失的 JWT 密钥。不要把它提交到 Git。打开 [管理端](http://localhost:8787/admin)，或调用 `GET /api/functions/health`。加上 `--open` 会自动打开管理端。

## 2. 选择 SDK 入口

同一个包提供 `@eslizn/flarebase/web`（浏览器）、`@eslizn/flarebase/admin`（受信任的服务）、`@eslizn/flarebase/ssr`（带会话的服务端）、`@eslizn/flarebase/auth-ui-react`（React）和 `@eslizn/flarebase/react-native`（移动端）。React 和 React Native 项目需要自行提供平台依赖。

## 3. 定义第一张表

在 `flarebase.config.ts` 里把第一张表加到主数据库：

```typescript
import { defineConfig } from '@eslizn/flarebase';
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

本地开发服务器会自动重载。配置更新后，`posts` 会出现在管理端。

也可以在本地管理端的表结构编辑器里加表。它会把改动写回 `flarebase.config.ts` 的 `database.tables`。

## 4. 连接并使用

:::tip 移动端上的 localhost
在开发机的浏览器里可以使用 `http://localhost:8787`。移动运行时要换成设备能够访问的地址：

- Android 模拟器：`http://10.0.2.2:8787`
- iOS 模拟器：`http://127.0.0.1:8787`
- 真机：`http://<your-lan-ip>:8787`
:::

<Tabs groupId="sdk-language">
<TabItem value="js" label="JavaScript" default>

```typescript
import { createClient } from '@eslizn/flarebase/web';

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
import { createClient } from '@eslizn/flarebase/react-native';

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

:::tip 每个部署一份表目录
在 `database.tables` 中定义表，并用 `client.table(name)` 访问。
表默认使用 D1；需要独立的 SQLite Durable Object 时设置 `storage: 'do'`。
用 `ownerId` 或 `workspaceId` 这类字段和表访问规则控制用户能读写哪些行。查询过滤不是访问规则。

详见 [数据隔离与多租户](/docs/why-flarebase/data-isolation)。
:::

## 5. 部署到 Cloudflare

```bash
cp .env.example .env.worker
npm run deploy -- --env-file .env.worker
```

用 `npm run deploy -- --dry-run` 检查 Worker 打包结果，不会发布。

## 下一步

- [**配置 →**](./configuration) — 编写 `flarebase.config.ts`
- [**静态前端 →**](./static-frontend) — 配置预构建前端资源
- [**数据库 →**](../database/client-sdk) — 了解 CRUD
- [**认证 →**](../authentication/email-password) — 配置用户登录
