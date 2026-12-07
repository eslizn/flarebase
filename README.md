<p align="center">
  <img src="docs/static/img/logo-icon.svg" width="80" height="80" alt="FlareBase 标志">
</p>

<h1 align="center">FlareBase</h1>

<p align="center"><strong>面向 Cloudflare Workers 的 TypeScript 后端框架</strong></p>

**[快速开始](#快速开始)** · [用户文档](docs/docs/index.mdx) · [部署指南](docs/docs/getting-started/deployment.md) · [自托管](examples/workerd-self-host/README.md)

把数据模型、访问权限和服务端逻辑写进项目代码，用 SDK 接入 Web 或移动端。FlareBase 将 Worker、CLI、SDK 和 `/admin` 管理端放在同一个 Git 发布包里，让同一套业务代码可以本地调试，也可以部署到托管 Workers 或自管的 workerd 容器。

## 核心能力

| 能力 | 能用它做什么 |
| --- | --- |
| **数据与权限** | 用 TypeScript 定义表、访问规则和生命周期回调。业务表默认使用主 D1；有独立存储需求的表可选 SQLite Durable Objects，两类表共用 API 和 SDK。 |
| **身份与会话** | 接入邮箱密码、OAuth 或匿名登录，管理用户、会话和服务端密钥。 |
| **实时应用** | 订阅表和记录的变化，或用 Room 同步房间状态和在线成员、发送实时信号。 |
| **文件与业务逻辑** | 用 R2 管理上传和访问权限；通过 HTTP、定时任务、数据或认证事件触发服务端函数。 |
| **管理后台** | 在 `/admin` 浏览数据、管理用户和文件；本地开发时可通过界面编辑表结构。 |

## 快速开始

**准备：** Node.js 26+ 和 Git。从公开 GitHub 标签安装，不需要 GitHub 登录、SSH 密钥或 npm 账号。使用 npm 12 时，在项目的 `.npmrc` 中添加 `allow-git=root`。

**1. 安装。** 把下面的依赖合并到业务项目的 `package.json`，并将示例标签 `v1.0.0` 替换为[已发布的 Git 标签](https://github.com/eslizn/flarebase/tags)。标签包含预构建安装包；不要用源码分支 `master` 代替，也不要运行 `npm install flarebase`（它会从 npm 注册表取包）。

```json
{
  "dependencies": {
    "flarebase": "git+https://github.com/eslizn/flarebase.git#v1.0.0"
  },
  "devDependencies": {
    "wrangler": "4.114.0"
  }
}
```

**2. 初始化并启动。**

```bash
npm install
node --input-type=module -e 'import { run } from "flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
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
import { createClient } from 'flarebase/web';

const client = createClient('http://localhost:8787');
const { items } = await client.table('posts')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .getList();
```

同一个依赖还提供 `flarebase/admin`（受信服务端）、`flarebase/ssr`（服务端会话）、`flarebase/auth-ui-react`（React 认证界面）及 `flarebase/react-native`（移动端）。只使用 SDK 的项目无需安装 Wrangler。参阅 [SDK 指南](docs/docs/sdks/overview.md)。

## 三种运行方式

| 方式 | 适合 | 入口 |
| --- | --- | --- |
| **本地 · Miniflare** | 热重载、调试和隔离测试，不读写生产数据 | `npm run dev -- --env-file .env.local` |
| **托管 · Cloudflare Workers** | 使用 Cloudflare 托管绑定，由 CLI 管理部署 | `npm run deploy -- --env-file .env.worker` |
| **自托管 · workerd（实验性）** | 自己运维单机容器，状态保存在 Docker 卷中 | [官方 workerd 镜像模板](examples/workerd-self-host/README.md) |

标准 Cloudflare 部署请设置 `release: true`，并用私有环境文件或 Workers Secrets 提供应用密钥。加上 `--dry-run` 可先预检，不会发布 Worker。自托管不是 CLI 部署目标，也不包含全部 Cloudflare 托管服务。旧版用户请先阅读 [迁移指南](docs/docs/guides/migration.md)。

## 贡献与发布

参阅 [开发指南](CONTRIBUTING.md) 和 [更新日志](CHANGELOG.md)。贡献者可运行 `pnpm install --frozen-lockfile`、`pnpm build` 和 `pnpm test:unit`；维护者用 `pnpm release:stage <空目录>` 生成候选包。

发布 CI 在独立业务项目中验证 Miniflare 重启、workerd 容器替换和 Cloudflare 部署预检。维护者可从 `FlareBase` 工作流手动推送已验证的 Git 标签；推送后会再验证一次无凭据的 HTTPS 安装。包内的 `build-info.json` 记录对应的源码提交。

## 许可证

FlareBase 基于 [EdgeBase v0.5.0](https://github.com/edge-base/edgebase/releases/tag/v0.5.0) 的源码快照 `7e621cb69fd1d6d2bd697e29e9ea1f5394b50733`，保留其 MIT 许可和版权声明。详见 [LICENSE](LICENSE)。
