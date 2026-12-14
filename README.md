# FlareBase

FlareBase 是面向 Cloudflare Workers 的 TypeScript 后端框架，通过 GitHub Packages 的 `@eslizn/flarebase` 交付。一个安装包里包含运行时、CLI、SDK 和 `/admin` 管理端。业务项目把表、访问规则、钩子和函数写进自己的代码，再用 SDK 接到 Web 或移动端。本地开发使用 Wrangler；CLI 的生产部署目标是 Cloudflare Workers。业务项目也可以自行打包到独立的 workerd 进程，示例不构成新的 CLI 部署目标。

同一套代码覆盖这些能力：

- **数据与权限**：用 TypeScript 定义表、访问规则和生命周期回调。业务表默认使用主 D1；需要独立存储的表可以改用 SQLite Durable Objects，两类表共用同一套 API。
- **身份与会话**：邮箱密码、OAuth 或匿名登录，以及用户、会话和服务端密钥。
- **实时**：订阅表和记录的变化，或用 Room 同步房间状态、在线成员和实时信号。
- **文件与函数**：用 R2 管理上传和访问权限；函数可由 HTTP、定时任务、数据或认证事件触发。
- **管理端**：在 `/admin` 查看数据、用户和文件。`release: true` 时访问规则改为默认拒绝。

规则、钩子和运行时行为的契约在各包 README 中。业务项目安装后读 `node_modules/@eslizn/flarebase/README.md`。

## 业务项目

安装 GitHub Packages 上的 `@eslizn/flarebase`。`canary` 在 `master` 通过 CI 后更新；`latest` 是另行发布的正式版。不要安装源码分支，也不要从公共 npm 注册表安装同名包。

准备 Node.js 26+。在 `~/.npmrc` 配置 GitHub Packages 的读取令牌，并在业务项目 `.npmrc` 中加入 `@eslizn:registry=https://npm.pkg.github.com`。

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

本地开发是 `npm run dev -- --env-file .env.local`。托管 Cloudflare Workers 是 `npm run deploy -- --env-file .env.worker`。自托管 workerd 不是 CLI 部署目标，见 `examples/workerd-self-host/README.md`。

显式声明的表和存储访问规则在两种模式下都执行。规则缺省时，`release: true` 拒绝，其他情况放行。规则、钩子和运行时行为在已安装的 `node_modules/@eslizn/flarebase/README.md`。

## 本仓库

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test:unit
```

SDK 端到端在构建之后运行。测试服务使用一次性 Worker 状态，默认端口 8688，模拟 FCM 使用 9099。

```bash
node scripts/run-with-services.mjs --server --mock-fcm -- node packages/sdk/js/scripts/run-e2e.mjs
pnpm --dir packages/server run test:e2e
```

管理端端到端需要本机 Chromium。默认端口 8788 被占用时设置 `FLAREBASE_LIVE_API_PORT`。

```bash
pnpm --dir packages/dashboard exec playwright install chromium
pnpm --dir packages/dashboard run test:e2e:live
```

维护者用 `pnpm release:stage <空目录>` 生成候选包。推送到 `master` 时，CI 按变更路径选择检查；需要发布的变更通过所有选定检查后才更新 `canary`。手动发布 `latest` 需在默认分支勾选 `publish`，并通过全量 CI。包内 `build-info.json` 记录对应的源码提交。发行记录见 `CHANGELOG.md`。

本仓库基于 EdgeBase v0.5.0 的源码快照 `7e621cb69fd1d6d2bd697e29e9ea1f5394b50733`，保留其 MIT 许可。见 `LICENSE`。
