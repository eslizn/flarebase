# FlareBase

FlareBase 是基于 Cloudflare Workers 的后端框架，包含认证、数据库、实时订阅、存储、函数、房间、推送和 `/admin` 管理端。同一业务项目可用 Wrangler 本地开发、部署至 Cloudflare，或通过 Docker 自托管。业务表默认使用主 D1，也可以用 `storage: "do"` 为单张表配置独立的 SQLite Durable Object；两类表共用表 API 和 SDK。

## 在业务项目中安装

在业务项目的 `package.json` 中声明同一私有仓库的已验证发布标签。以下使用 `v1.0.0` 作为示例；合入 `master` 不等于发布安装包。

```json
{
  "dependencies": {
    "flarebase": "git+ssh://git@github.com/eslizn/flarebase.git#v1.0.0"
  },
  "devDependencies": {
    "wrangler": "4.114.0"
  }
}
```

开发机和 CI 需要该仓库的 Git 读取权限。npm 12 项目在 `.npmrc` 中配置 `allow-git=root`。发布标签包含预构建产物。业务项目使用 Node.js 22 或更新版本安装，并提交 `package-lock.json` 供 `npm ci` 重装。

```bash
npm install
node --input-type=module -e 'import { run } from "flarebase/tooling"; process.exitCode = await run(["init", "--no-dev"])'
cp .env.example .env.local
npm run dev -- --env-file .env.local
```

初始化会生成 `flarebase.config.ts`、示例函数、项目脚本和唯一的 `.env.example` 模板。CLI 不按文件名自动读取环境配置；这里显式选择 `.env.local`，缺少的本地 JWT 密钥只写入这份私有文件。启动后访问 [管理端](http://localhost:8787/admin) 或 [健康检查](http://localhost:8787/api/health)。

SDK 已包含在同一个 Git 依赖中。业务项目从 `flarebase` 导入配置和函数定义，从 `flarebase/web`、`flarebase/admin`、`flarebase/ssr`、`flarebase/auth-ui-react` 或 `flarebase/react-native` 导入相应 SDK。纯 SDK 项目不需要安装 Wrangler；Cloudflare 开发和部署项目显式安装上面的可选 peer。自定义 Worker 可从 `flarebase/platforms/cloudflare` 导入 preset。

## 部署和运维

- Cloudflare Workers 在 `flarebase.config.ts` 中设置 `release: true`，通过 `--env-file <文件>` 或 Workers Secrets 提供实例配置，通过 CLI 进程提供 Cloudflare 凭据。可先运行 `npm run deploy -- --dry-run --env-file .env.worker` 校验。
- Docker 通过 `npm run docker:build` 构建。从 `.env.example` 创建单独的私有文件后，用 `npm run docker:run -- --env-file .env.container --bootstrap-admin-email <email> --bootstrap-admin-password-file <file>` 启动。也可在业务项目中使用 [Compose 示例](examples/docker-compose/compose.yaml) 启动同一镜像，初始化步骤见[自托管文档](docs/docs/getting-started/self-hosting.md#docker-compose)。
- 执行 `npm run flarebase -- --help` 查看表级迁移、密钥、插件、日志和 `pack` 等操作。1.0 不接管或迁移 0.5 的数据资源和 Docker 卷；需要独立新部署。参阅[迁移指南](docs/docs/guides/migration.md)制定切换计划。

## 维护与发布

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test:unit
pnpm release:stage /path/to/empty-release-directory
```

GitHub Actions 在独立业务项目中验证候选包，并用实际 Docker 容器验证同卷重建。维护者可手动运行 `FlareBase` 工作流并选择 `publish`，将同一份已验证的产物推送到版本标签。标签对应的源码提交记录在包内的 `build-info.json`。

更多内容见 [用户文档](docs/docs/index.mdx) 和[开发指南](CONTRIBUTING.md)。

## 上游来源与许可证

FlareBase 基于 [EdgeBase v0.5.0](https://github.com/edge-base/edgebase/releases/tag/v0.5.0) 的源码快照 `7e621cb69fd1d6d2bd697e29e9ea1f5394b50733`，保留其 MIT 许可及版权声明。详见 [LICENSE](LICENSE)。设计和验收范围见 [首版规格](specs/flarebase/requirements.md)。
