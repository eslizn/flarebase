# FlareBase 首版技术设计

> 历史设计：多平台适配和自托管范围已由[仅 Cloudflare Workers](../flarebase-cloudflare-only/requirements.md)取代。

> 历史归档：适用于 FlareBase 0.5，不作为 1.0 的实施或验收依据。现行标准见 [Lean Core 计划](lean-core-plan.md)。

本设计落实[首版需求](./requirements.md)，通过同一私有 Git 仓库的预构建发布标签交付 FlareBase。

## 源码与消费边界

以 EdgeBase `v0.5.0`（`7e621cb69fd1d6d2bd697e29e9ea1f5394b50733`）的源码快照为基线。维护者继续用 pnpm workspace 构建和测试服务端、共享模块、SvelteKit 管理端、操作工具、JS/TS SDK 和插件核心。固定上游来源与 MIT 许可，移除其他语言 SDK 及其专用构建和发布入口。保留 JS/TS SDK 所需的 API 契约、生成流程和测试。[上游版本](https://github.com/edge-base/edgebase/releases/tag/v0.5.0)

业务项目安装一个 `flarebase` 包。主入口导出 `defineConfig`、`defineFunction` 和相关类型。公开子路径包括 `flarebase/core`、`flarebase/web`、`flarebase/admin`、`flarebase/ssr`、`flarebase/auth-ui-react`、`flarebase/react-native`、`flarebase/plugin` 和 `flarebase/tooling`。按上游入口保留相应的 ESM、CommonJS、类型声明和 CSS 导出。React、React DOM 和 React Native 等平台包作为按需 peer dependency，由使用相应入口的项目提供。Web 和 React Native 示例须验证打包时不会拉入服务端或操作工具代码。

包内交付可供 Wrangler 打包的 Worker 入口和源码、共享模块、已编译的 SDK 和操作工具、管理端静态资源及运行模板。安装包通过 npm 的 `bundleDependencies` 内置框架 workspace 模块。业务项目只在清单中声明 `flarebase`，通过公开子路径导入模块。第三方依赖写入安装清单并随业务项目的锁文件解析。操作工具从同一服务端包的 `flarebaseRuntime` 清单定位 Worker 源码和管理端资源，从业务项目目录加载配置和函数。源码工作区的清单指向 `packages/dashboard/build`，发布包将静态资源放在服务端包内并更新清单路径。

## 私有 Git 交付

源码分支维护源文件和构建流程。发布时由 CI 从固定源码提交和锁文件构建，生成独立发布提交并打不可覆写的版本标签。发布提交根目录是 npm 可安装包，包含 `package.json`、构建产物、运行模板、许可证和源码提交信息。包清单不含 `workspaces`、`workspace:*`、`bin` 或触发框架构建的 npm 生命周期脚本。第三方依赖由业务项目的包管理器解析并锁定，生产配置和凭据由各业务项目管理。

CI 从本地候选标签执行独立业务项目安装与运行验证。手动选择发布时，只读验证任务将对应标签与提交打包为 Git bundle，记录 SHA-256 校验值。具备仓库写权限的发布任务校验 bundle 并推送其中的同一标签。业务项目升级或回退通过修改依赖版本和锁文件完成。源码提交信息随安装包交付，可从已安装版本追溯构建来源。

以下示例使用假定的首个版本号。

```json
{
  "dependencies": {
    "flarebase": "git+ssh://git@github.com/eslizn/flarebase.git#v0.5.0"
  }
}
```

业务项目在项目级 `.npmrc` 配置 `allow-git=root` 以允许 npm 12 安装直接声明的 Git 依赖。开发机和 CI 使用独立配置的 Git 读取凭据及 SSH 主机验证。将 `package-lock.json` 提交到业务仓库，用 `npm ci` 重装锁定提交。升级时改用新的发布标签并更新锁文件。

Git 标签固定业务项目拿到的框架和管理端产物。`npm install` 完成即可导入 `flarebase` 和所需 SDK。pnpm、TypeScript 和 SvelteKit 的框架构建在 FlareBase 的 CI 中执行。[npm Git 依赖](https://docs.npmjs.com/cli/v12/configuring-npm/package-json/#git-urls-as-dependencies) · [npm 12 Git 安装配置](https://docs.npmjs.com/cli/v12/using-npm/config/#allow-git)

## 业务项目和脚本入口

业务仓库拥有 `flarebase.config.ts`、`functions/`、应用代码、部署配置和持久化资源。新项目可采用业务项目模板。已有业务仓库可直接导入 SDK，或使用初始化入口添加所需的框架文件。初始化复用上游的配置和目录管理，已有项目脚本发生重名时使用 `npm run flarebase -- <操作>` 调用框架。安装包目录视为只读，运行生成物放在业务仓库的 `.flarebase/`。

业务项目通过 `scripts/flarebase.mjs` 调用 `flarebase/tooling`，复用上游命令解析、结构化错误、子进程清理和退出码。模板中的脚本如下。

```json
{
  "scripts": {
    "flarebase": "node scripts/flarebase.mjs",
    "dev": "node scripts/flarebase.mjs dev",
    "deploy": "node scripts/flarebase.mjs deploy",
    "docker:build": "node scripts/flarebase.mjs docker build",
    "docker:run": "node scripts/flarebase.mjs docker run"
  }
}
```

```js
import { run } from 'flarebase/tooling';

process.exitCode = await run(process.argv.slice(2));
```

完整操作通过 `npm run flarebase -- <操作>` 调用。工具默认以业务项目根目录为工作目录。

| 分组 | 要保留的操作 |
| --- | --- |
| 工作流 | `init`、`dev`、`deploy`、`logs`、`destroy` |
| 数据和帐号 | `typegen`、`migration`、`migrate`、`seed`、`backup`、`export`、`neon`、`secret`、`keys`、`admin` |
| 扩展和诊断 | `plugins`、`create-plugin`、`webhook-test`、`describe`、`telemetry` |
| 应用交付 | `pack --format dir`、`portable`、`archive`，保留上游平台边界和应用启动器 |

`upgrade` 需要明确指定目标发布标签，沿用已声明的私有 Git 地址并交由 npm 更新依赖和锁文件。旧全局命令的 shell 补全以项目脚本帮助和参数文档替代。上游注册表更新检查和对外发布脚本从操作路径移除。`telemetry` 沿用上游默认关闭的本地行为。

## 运行与部署

| 目标 | 构建与运行 |
| --- | --- |
| 本地 | 用已安装包准备 Wrangler 运行目录、业务配置和开发密钥，沿用本地模拟与热更新，挂载 `/admin`。 |
| Cloudflare | 将同一业务项目的 Worker、配置、函数和管理端资产打包，经 Wrangler 发布。沿用上游绑定生成、迁移和密钥管理，稳定复用同一 FlareBase 项目的资源标识。 |
| Docker | 沿用上游自托管构建、入口、运行代际与调度逻辑。镜像消费业务项目生成的运行包，依实际目标平台解析原生依赖。私有 Git 凭据仅供业务项目取包。[Compose 示例](../../examples/docker-compose/compose.yaml)使用业务项目构建的镜像，并挂载数据卷保存运行状态与数据。 |

SvelteKit 管理端构建为静态资源，由三个目标的同一服务端入口提供 `/admin`、子路由、资源与 API。保留上游管理页面、鉴权和权限边界。部署模板、HTTP 协议中带品牌的名称、环境变量、生成物、插件示例及 SDK 使用一致的 FlareBase 命名。首次部署使用 FlareBase 标识，后续同一实例的资源名、迁移记录与数据目录保持稳定。

## 命名边界

对包导出、类型名、环境变量、生成代码、浏览器存储键、服务请求头和部署标识进行联动重命名。新增业务项目接触的文件为 `flarebase.config.ts` 和 `.flarebase/`，品牌化请求头例如 `X-FlareBase-Service-Key`。保留 `/admin` 等通用 API 路径以及第三方平台绑定的契约。文档、模板和锁文件随代码同步更新，保留上游的版权、许可和来源。

## 验证

1. 维护仓库执行框架、管理端和 JS/TS SDK 的构建与上游相关测试。用目标平台的 Node、npm 和 Wrangler 版本确认运行矩阵。
2. 在仓库外的空白业务项目，通过私有 Git 版本安装并从锁文件重装。验证配置、函数、浏览器 SDK、管理 SDK、SSR、React Auth UI 和 React Native 入口，以及脚本参数、错误、退出码和便携打包。
3. 用同一业务项目验证本地、Cloudflare 和 Docker 的 API 与 `/admin`。覆盖管理端初始化、认证、记录写入、文件操作、函数和实时连接。生产验收验证 Cloudflare 重部署与 Docker 重建后的数据，及备份恢复。
4. 检查交付清单与生成物，确认安装和运行不解析 EdgeBase 自有 npm 包，镜像和依赖地址不包含 Git 凭据，产物只在许可证和上游来历处保留原品牌。

已用 Node 24 和 pnpm 9.15.0 构建框架、管理端和 JS/TS SDK。从本地临时 Git 标签在仓库外的业务项目执行 npm 安装、锁文件重装、SDK 类型检查和浏览器打包。使用已安装版本验证了本地 API 与管理端、Cloudflare dry-run、Docker 同卷重建及三种打包格式。私有远端安装、正式标签和 Cloudflare 实际部署的验收状态见实施清单。

实施顺序与交付检查见[实施清单](./tasks.md)。
