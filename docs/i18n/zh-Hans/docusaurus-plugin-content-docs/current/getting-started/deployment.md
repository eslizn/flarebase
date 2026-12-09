---
sidebar_position: 3
---

# 部署

同一套 FlareBase 应用以三种方式使用 Workers 运行时。按谁持有基础设施、状态放在哪里来选择。

| 环境 | 如何启动 | 状态 |
| --- | --- | --- |
| 本地开发 | `npm run dev -- --env-file .env.local` | 本机上隔离的 Wrangler/Miniflare 状态 |
| 自托管（实验性） | [官方 workerd Docker 镜像](./workerd-self-host.md) | Docker 主机上的命名卷 |
| Cloudflare Workers | `npm run flarebase -- deploy --env-file .env.worker` | Cloudflare 托管的绑定 |

## Cloudflare Workers

部署到 Cloudflare Workers。如果用文件提供配置，先复制模板，填好私有值，再指定这个文件：

```bash
cp .env.example .env.worker
npm run flarebase -- deploy --env-file .env.worker
```

要校验配置并准备 Worker、但不创建资源也不发布，使用 `npm run deploy -- --dry-run --env-file .env.worker`。它不会核验线上绑定或凭据。真正部署时去掉 `--dry-run`。

首次部署时，FlareBase 会处理 Cloudflare 登录：

1. 用 `wrangler whoami` 检查是否已登录
2. 需要时打开浏览器登录（不必手动执行 `wrangler login`）
3. 检测账户 ID，并自动配置 `wrangler.toml`

`release: true` 时，CLI 还会询问引导管理员邮箱。如果已部署的实例还没有管理员账户，CLI 会询问第一个管理员密码，并通过 Service Key 保护的管理路径创建该账户，而不是暴露一个公开的浏览器初始化表单。

如果 Worker 在 `wrangler.toml` 里配置了 Cloudflare 自定义域名，把该 HTTPS 源站传给部署后检查和管理员引导。FlareBase 会先在已登录的 Cloudflare 账户中核验这个域名的生产绑定，再使用它。

```bash
npm run deploy -- --env-file .env.worker --bootstrap-admin-url https://api.example.com
```

**要求：** 一个 Cloudflare 账户，以及应用所用服务的访问权限。费用、配额和备份保留取决于账户计划和资源类型。参见 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/)、[D1 恢复](https://developers.cloudflare.com/d1/reference/time-travel/) 和 [R2 定价](https://developers.cloudflare.com/r2/pricing/)。

:::info R2 存储
<div className="docs-badge-row">
  <span className="docs-badge docs-badge--free">免费计划</span>
  <span className="docs-badge docs-badge--setup">开通计费</span>
</div>

如果部署会创建 R2，先在 Cloudflare 控制台开通：**R2 Object Storage → Get Started**。
:::

:::tip CI/CD
使用 Node.js 26 或更新版本运行 CLI。在 Cloudflare Workers Builds 中，用 `NODE_VERSION` 或项目根目录的 `.node-version` 选择 Node.js 26。非交互部署时，用环境变量提供 `CLOUDFLARE_API_TOKEN`。
:::

## 本地开发

用项目固定的 Wrangler 及其 Miniflare 运行时做测试和热重载，不要把它当作生产宿主。FlareBase 会在启动 Wrangler 之前准备绑定、静态资源和按槽隔离的私有状态。生成的项目使用 `wrangler.toml`，而不是较新的 [`cf dev` 流程](https://developers.cloudflare.com/cf/wrangler/) 和 `cloudflare.config.ts`。

```bash
npm run flarebase -- dev --env-file .env.local
```

| 项目 | 说明 |
|---------|--------|
| 适合 | 开发和测试 |
| 数据 | 本地文件系统 |
| 要求 | Node.js 26+ 和固定版本的 Wrangler |

如果应用定义了预构建前端，参见 [静态前端指南](/docs/getting-started/static-frontend)。

## 用 workerd 自托管

用 [单机 workerd Docker 模板](./workerd-self-host.md) 在没有 Cloudflare 账户的情况下运行打包后的 Worker。单独保留状态卷和只读的运行时配置；托管的 Cloudflare 资源和 Miniflare 状态不能和它互换。

## 环境变量

每个需要私有文件的实例都从同一份 `.env.example` 复制。显式选择文件；CLI 不会扫描项目里的环境文件。开发和已部署实例的凭据保持独立。

### 边缘（Cloudflare Workers）

```bash
cp .env.example .env.worker
# Fill in the runtime values for this instance, then deploy.
npm run flarebase -- deploy --env-file .env.worker
```

也可以逐个手动设置密钥：

```bash
npm run flarebase -- secret set JWT_USER_SECRET
npm run flarebase -- secret set JWT_ADMIN_SECRET
```

:::info
`SERVICE_KEY` 在首次部署时自动生成，不必手动设置。如果项目还没有管理员，部署命令会用这把密钥创建第一个管理员账户。
:::

### 本地开发

```bash
# Provide JWT secrets through the process environment or use --env-file .env.local
npm run flarebase -- dev
```
