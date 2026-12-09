<p align="center"><strong>中文</strong> · <a href="README.en.md">English</a></p>

<p align="center">
  <img src="docs/static/img/logo-icon.svg" width="80" height="80" alt="FlareBase 标志">
</p>

<h1 align="center">FlareBase</h1>

<p align="center"><strong>面向 Cloudflare Workers 的 TypeScript 后端框架</strong></p>

**[快速开始](#快速开始)** · [用户文档](docs/docs/index.mdx) · [部署指南](docs/docs/getting-started/deployment.md) · [自托管](examples/workerd-self-host/README.md)

把数据模型、访问权限和服务端逻辑写进项目代码，用 SDK 接入 Web 或移动端。FlareBase 将 Worker、CLI、SDK 和 `/admin` 管理端放在同一个 `@eslizn/flarebase` 安装包里，让同一套业务代码可以本地调试，也可以部署到托管 Workers 或自管的 workerd 容器。

## 核心能力

| 能力 | 能用它做什么 |
| --- | --- |
| **数据与权限** | 用 TypeScript 定义表、访问规则和生命周期回调。业务表默认使用主 D1；有独立存储需求的表可选 SQLite Durable Objects，两类表共用 API 和 SDK。 |
| **身份与会话** | 接入邮箱密码、OAuth 或匿名登录，管理用户、会话和服务端密钥。 |
| **实时应用** | 订阅表和记录的变化，或用 Room 同步房间状态和在线成员、发送实时信号。 |
| **文件与业务逻辑** | 用 R2 管理上传和访问权限；通过 HTTP、定时任务、数据或认证事件触发服务端函数。 |
| **管理后台** | 在 `/admin` 浏览数据、管理用户和文件；本地开发时可通过界面编辑表结构。 |

## 快速开始

**准备：** Node.js 26+ 和 Git，并在 `~/.npmrc` 配置 GitHub Packages 读取令牌（`//npm.pkg.github.com/:_authToken=<PAT_with_read:packages>`），在业务项目 `.npmrc` 中添加 `@eslizn:registry=https://npm.pkg.github.com`。不要直接安装源码分支 `master`，也不要从公共 npm 注册表安装未经授权的同名包。

**1. 安装。** 把下面的依赖合并到业务项目的 `package.json`（使用最新 `master` 预览版可写 `"canary"`，正式版使用对应语义版本号）：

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

**2. 初始化并启动。**

```bash
npm install
node --input-type=module -e 'import { run } from "@eslizn/flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
cp .env.example .env.local
npm run dev -- --env-file .env.local
```

打开 [管理端](http://localhost:8787/admin)，或访问 [健康检查](http://localhost:8787/api/health)。开发服务器使用 Miniflare，在指定的私有环境文件中补齐缺失的本地 JWT 密钥；请勿提交该文件。提交 `package-lock.json` 后，团队和 CI 可用 `npm ci` 重现安装。

## 从一张表到应用

在 `flarebase.config.ts` 的 `database.tables` 中添加下面的 `posts`，保留原有配置。在 `release: true` 时，这些规则允许公开读取，但写入需要登录。

```typescript
posts: {
  schema: { title: { type: 'string', required: true } },
  access: { read: true, insert: (auth) => auth !== null },
},
```

在 Web 应用中，用 SDK 读取数据：

```typescript
import { createClient } from '@eslizn/flarebase/web';

const client = createClient('http://localhost:8787');
const { items } = await client.table('posts')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();
```

同一个依赖还提供 `@eslizn/flarebase/admin`（受信服务端）、`@eslizn/flarebase/ssr`（服务端会话）、`@eslizn/flarebase/auth-ui-react`（React 认证界面）及 `@eslizn/flarebase/react-native`（移动端）。只使用 SDK 的项目无需安装 Wrangler。参阅 [SDK 指南](docs/docs/sdks/overview.md)。

## 三种运行方式

| 方式 | 适合 | 入口 |
| --- | --- | --- |
| **本地 · Miniflare** | 热重载、调试和隔离测试，不读写生产数据 | `npm run dev -- --env-file .env.local` |
| **托管 · Cloudflare Workers** | 使用 Cloudflare 托管绑定，由 CLI 管理部署 | `npm run deploy -- --env-file .env.worker` |
| **自托管 · workerd（实验性）** | 自己运维单机容器，状态保存在 Docker 卷中 | [官方 workerd 镜像模板](examples/workerd-self-host/README.md) |

标准 Cloudflare 部署请设置 `release: true`，并用私有环境文件或 Workers Secrets 提供应用密钥。加上 `--dry-run` 可先预检，不会发布 Worker。自托管不是 CLI 部署目标，也不包含全部 Cloudflare 托管服务。旧版用户请先阅读 [迁移指南](docs/docs/guides/migration.md)。

## 贡献与发布

参阅 [开发指南](CONTRIBUTING.md) 和 [更新日志](CHANGELOG.md)。贡献者可运行 `pnpm install --frozen-lockfile`、`pnpm build` 和 `pnpm test:unit`；维护者用 `pnpm release:stage <空目录>` 生成候选包。

每次推送至 `master` 并通过全量 CI（包括 Miniflare、workerd 容器与打包安装包冒烟测试）后，工作流会自动将预构建包 `@eslizn/flarebase` 发布至 GitHub Packages 的 `canary` dist-tag；手动勾选 `publish` 触发 `FlareBase` 工作流则会发布 `latest` 正式版本，随后通过无源码凭据安装校验。包内 `build-info.json` 记录对应的源码提交。

## 许可证

FlareBase 基于 [EdgeBase v0.5.0](https://github.com/edge-base/edgebase/releases/tag/v0.5.0) 的源码快照 `7e621cb69fd1d6d2bd697e29e9ea1f5394b50733`，保留其 MIT 许可和版权声明。详见 [LICENSE](LICENSE)。
