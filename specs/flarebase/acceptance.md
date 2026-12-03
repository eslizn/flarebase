# FlareBase 首版验收记录

> 历史归档：适用于 FlareBase 0.5，不作为 1.0 的实施或验收依据。现行标准见 [Lean Core 计划](lean-core-plan.md)。

2026-11-17。验收依据是[首版需求](requirements.md)。使用 Node.js 24、pnpm 9.15.0、Miniflare、Chromium 和独立的 Docker 测试资源。首次验收时通过 `apisvr.cn` 检查已部署实例。后续本地修复记录见下文。

## 首次验收结论

核心安装、启动、认证、数据库常规操作、存储和管理端具备可复现的通过证据。首版整体验收未通过，主要阻断是 Docker 备份创建失败、线上查询参数校验返回 500，以及私有远端发布标签缺失。现有套件覆盖面较广，发布工作流缺少几条能够发现这些问题的端到端检查。

## 阻断与测试缺口

1. **Docker CLI 备份创建失败。** 在独立 Docker 数据卷中写入 D1 记录和 R2 文件后执行 `backup create --include-storage`，CLI 在导出 Durable Object 阶段抛出 `Cannot convert undefined or null to object`，未生成归档，恢复未执行。用相同 Git 制品单独请求备份接口，确认枚举结果包含未初始化的 `shared` DO，导出接口将其 `needsCreate` 转成 HTTP 200，响应没有 CLI 接下来访问的 `tables`。应补从 Git 安装的应用向新卷恢复的用例，覆盖空库、已有数据、动态实例和 R2 文件。 [CLI 行数汇总](../../packages/cli/src/commands/backup.ts#L832) · [备份接口](../../packages/server/src/routes/backup.ts#L595) · [备份单测](../../packages/cli/test/backup.test.ts)
2. **数据库查询接收无效过滤器。** 本地集成测试和线上均复现 `filter={}` 返回 HTTP 500。原因是 JSON 解析后直接按元组数组使用。线上 `orFilter={}` 返回 200 并忽略过滤器。应对普通查询和管理端代理验证容器及元组结构，并覆盖对象、标量、错误元组和有效数组。 [查询解析](../../packages/server/src/lib/query-engine.ts#L1317) · [集成用例](../../packages/server/test/integration/security.test.ts#L498)
3. **分页断言滞后于接口契约。** 两个集成用例在未请求统计总数时断言 `total` 为数字。线上直连已验证默认 `null`、`includeTotal=true` 返回数字。修复测试时应保留强断言，分别覆盖两种请求和管理端代理。 [分页契约](../../docs/docs/database/client-sdk.md#L346) · [管理端用例](../../packages/server/test/integration/admin.test.ts#L2220) · [列表用例](../../packages/server/test/integration/do-lifecycle.test.ts#L481)
4. **真实 Worker 的浏览器测试入口无法直接运行。** 旧启动脚本仍切到 `packages/admin`，Worker 启动脚本依赖根目录的 `tsx` 与 `flarebase.config.ts`。用隔离测试应用和同源管理端启动后，完成了首次管理员创建、登出和未授权跳转，随后浏览器诊断断言因无会话时刷新接口返回 400 而失败。串行套件的后两条未执行。 [浏览器用例](../../packages/dashboard/e2e/live/admin-live.spec.ts#L14)
5. **发布检查未覆盖已发现的回归。** 当时 GitHub Actions 执行构建、少量单测、文档和本地 Git smoke。整套服务端集成、真实管理端浏览器、SDK 端到端和 Docker 备份恢复未进入发布验收。202 个生成接口的 smoke 清单没有标记跳过，但许多断言只确认状态小于 500，无法验证业务结果、权限矩阵和数据持久性。 [生成 smoke 断言](../../tools/smoke-gen/generate-smoke.ts#L568)
6. **实际私有 Git 发布尚未成立。** 已用 SSH 查询 GitHub，远端有 `master`，未返回 `v0.5.0` 标签。远端 `master` 与本地空树 HEAD 相同。源代码当前在工作区，远端 Git 安装、升级、回退及全新检出的构建尚无验收证据。本地 Git 包从空白业务项目安装和锁文件重装均通过。 [Git 发布要求](requirements.md#验收条件) · [本地制品 smoke](../../scripts/smoke-git-release.mjs)

## 首次测试执行

| 套件 | 结果 | 范围 |
| --- | --- | --- |
| 服务端默认单测及覆盖率 | 2,976 通过，11 跳过 | 之后用独立 PostgreSQL 16.13 补跑全部 11 项并通过 |
| 其余工作区单测 | 2,328 通过，4 跳过 | CLI、管理端、共享模块、JavaScript SDK、React Auth UI、React Native。Linux 便携分发补跑 2 项并通过，剩余为 macOS 用例 |
| 服务端 8 分片集成 | 2,575 项，3 项持续失败 | 首轮 2,571 通过，4 失败。认证 hook 用例在重跑时通过。其余三项见上方 |
| JS SDK 端到端 | 310 通过 | Core、Web、Admin、SSR，使用本地真实 Worker 与模拟服务 |
| React Native SDK 端到端 | 88 通过 | 使用本地真实 Worker 与模拟 FCM，手机实机待验收 |
| Chromium 管理端 | 5 个模拟 API 业务流程通过，真实 Worker 套件仍有失败 | 覆盖登录退出、SQL、用户、存储和运维页面。`apisvr.cn` 另经真实浏览器登录并访问表、文件、用户页面 |
| 文档与 SDK 契约 | 通过 | 六组文档校验、SDK 角色合同及 515 条生成包装器断言 |
| 本地 Git 包 smoke | 通过 | `npm install`、`npm ci`、类型检查、浏览器打包、`npm run dev`、API 和管理端入口 |
| 工作区构建 | 通过 | 服务端、管理端、操作工具、JavaScript SDK 和 React Native |

服务端 V8 单测覆盖率为语句 75.00%、行 75.00%、分支 86.98%、函数 83.56%。统计仅纳入配置指定的 `src/lib/**/*.ts` 文件，配置排除了若干由集成测试覆盖或尚无专门单测的文件。 [覆盖率配置](../../packages/server/vitest.unit.config.ts#L11)

## 首次验收边界

| 功能 | 已验证 | 仍缺证据 |
| --- | --- | --- |
| 源码和 Git 交付、项目脚本、命名 | 本地标签安装、锁文件重装、业务项目启动、无独立二进制、公开入口与 FlareBase 管理端 | 远端标签、全新检出、远端升级与回退 |
| 认证与管理端 | 真实域名浏览器登录、未授权保护、用户／表／文件页面，D1 和独立 PostgreSQL 的认证回归 | 完整页面巡检、会话过期与弱网恢复、生产 OAuth、邮件及 Turnstile |
| 数据库与存储 | 本地 CRUD、权限、迁移等测试，线上 D1、R2 与重部署持久性已有实测记录；本次复验分页与访问 | 修正无效过滤器与分页断言，补 Cloudflare 和 Docker 的完整备份恢复 |
| 实时订阅、Room、函数与推送 | Miniflare WebSocket 协议、Room 状态测试，线上示例函数，SDK 测试使用模拟 FCM | 线上真实 WebSocket 断线重连与跨实例隔离、真实 Firebase、Android 和 iOS 设备 |
| 插件及框架运维 | 有本地集成和 CLI 回归，包含打包、密钥、部署和资源清理；本次另复现备份阻断 | 带真实数据的部署、迁移、回滚和恢复组合流程 |
| SDK 平台与运行环境 | Web、Admin、SSR 本地 HTTP E2E，React Auth UI 组件测试，React Native SDK 本地 E2E，Cloudflare HTTPS 和 Docker 启动 | React Auth UI 与真实外部认证、React Native 实机，以及发布 Git 包在各目标运行时的真实导入 |

## 回归修复与复验

- 普通列表和管理端代理统一校验 `filter` 和 `orFilter`。测试覆盖无效 JSON、错误容器、错误元组、超限 OR 条件、有效过滤结果以及分页总数的默认值与显式计数。认证 hook 用测试 KV 跨 Worker 隔离区核对实际上下文，Room hook 用例等待服务端确认断开后再加入房间。
- 本地 Git 候选包通过 `npm install`、`npm ci`、类型检查、SSR 和 React Auth UI 导入、浏览器和 React Native 打包以及业务 Worker 启动。Docker 使用同一候选包完成空库备份、写入数据、生成归档和恢复到全新独立卷，校验 D1、静态和动态 Durable Objects 记录以及 R2 文件字节。D1 集成用例另验证归档后写入被清除、其他命名空间元数据保留。
- JS SDK 的 310 项与 React Native SDK 的 88 项端到端用例通过。React Native 新断言验证真实 WebSocket 在断开后重订阅并收到更新，以及 Room 动作的共享状态。Chromium 通过 5 个模拟 API 流程与 3 个真实本地 Worker 流程。管理端无刷新 Cookie 时返回 HTTP 401，显式空请求体仍返回 HTTP 400。
- 服务端完整集成的 69 个文件、2,578 项均在八分片首轮通过。工作区单测分批共通过 5,317 项，含独立 PostgreSQL 与 Linux 便携包。两项 macOS 用例需要在 macOS 运行。便携包测试改用异步子进程，解决了同步打包时 Vitest 进程通信超时的问题。
- GitHub Actions 已纳入 PostgreSQL、服务端完整集成、SDK 端到端、Chromium 管理端和 Docker 恢复。本地通过 `actionlint` 与文档校验。

## 仍需独立环境验收

- 在独立 Cloudflare Worker 与持久化资源上验证备份恢复，并验证部署新版本后的 `apisvr.cn`。Docker 部署升级前已经存在的动态 Durable Objects 需要在升级后至少访问一次，控制库才能发现这些实例。
- 私有远端正式标签发布，以及真实消费项目的 SSH 安装、升级和回退。本地候选 Git 标签已用于安装与恢复测试。
- 外部 OAuth、邮件、Turnstile、真实 Firebase 以及 iOS、Android 设备。当前相关端到端用例采用本地 Worker 和模拟外部服务。
