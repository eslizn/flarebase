# FlareBase Lean Core / 多平台适配计划

> 历史设计：多平台适配和自托管范围已由[仅 Cloudflare Workers](../flarebase-cloudflare-only/requirements.md)取代。

> 状态：Phase 1 单 D1 本地端到端链路已验证；Phase 2 已接通 9 个正式表路由、无 namespace 的 Live 通知及数据库触发器，已移除旧 namespace 表路由；已接通受信任 upsert 和关系展开，查询构建器已收敛为 SQLite，Live actor 只接受扁平频道。Phase 4 已在模拟 Cloudflare API 上验证 Worker、D1、KV、Vectorize、R2 和 Turnstile 的归属，在实际 Docker 上验证同卷重建，并在仓库外安装并运行本地 1.0.0 候选 Git 包。本地 Worker 集成、两套 SDK 端到端、管理端 Chromium 和文档验证已通过；1.0 验收已按确认范围通过：Miniflare 跨进程持久性、模拟 Cloudflare 管理 API、Docker 同卷重建与候选包烟测。不部署真实 Cloudflare，也未发布 1.0。
> 基线：`master` @ `f39458f`（v1，0.5.0）。
> 目标版本：`1.0.0`（breaking change）。
> 实施历史：在 `lean-core` 落地，已快进合入 `master`（`417b784`）。后续以 `master` 为开发基线。

## 1. 范围

本计划包含两件事，按顺序执行：

1. **功能裁剪**：把当前多 namespace / 多 provider / 多租户 / 多功能的 FlareBase 收敛为“一部署 = 一项目 = 一个 D1”的 lean core。
2. **平台端口化**：先跑通 Cloudflare 单 D1 端到端链路，再补齐 §3.2 列出的全部端口与 Cloudflare adapter；全部通过契约验证才可发布 1.0。Node/CloudBase adapter 在后续 Phase 实现。

不在本轮实施：

- Node / CloudBase adapter 的完整实现（只做接口与 CF adapter）。
- 多 Git 仓库 / 多包发布（已否决，最终为单包交付）。
- 旧数据迁移工具（干净断代；旧资源手工清理）。

## 2. 最终决策

### 2.1 数据与运行时

| # | 决策 |
|---|---|
| 1 | 数据库 provider 仅保留 D1 |
| 2 | AUTH + CONTROL + 业务库合并为一个 D1，唯一绑定 `DB` |
| 3 | 一部署 = 一项目；删除 DB namespace / instance / 多租户 |
| 4 | 删除 `ENVIRONMENT` 与 Service Key `env`/`tenant`；旧约束报错，1.0 密钥重新签发且开发/生产分开 |
| 5 | 仅支持全新部署，不复用 0.5 资源或 Docker 卷，不提供迁移；`destroy` 不清理旧资源 |
| 6 | 保留 Database Live；channel `dblive:<table>[:<docId>]`；不补发历史，重连后重查 |
| 7 | Room：单一房间类型 + 多 roomId；`room(roomId)` |
| 8 | 保留插件；删除 plugin migration；删除表/函数 `plugin.name/` 前缀 |
| 9 | 保留用户自定义 KV + Vectorize；删除 D1 代理与 `admin.d1()` |
| 10 | 删除公开 SQL 与跨表事务；保留单表原子批写（见 §3.4） |
| 11 | 删除自研备份与导出；发布验证 Miniflare 跨进程持久性和 Docker 同卷重建，不要求真实云端部署或灾难恢复演练 |
| 12 | 通用表接口只认业务表清单；`_` 保留给内部表，业务 schema 元数据用 `_meta`，认证元数据用 `_auth_meta` |
| 13 | SDK：`client.table()`、`admin.table()`、`client.room(roomId)`；删 `DbRef`/`ContextManager` |
| 14 | 适配器粒度：按适配点 + 平台 preset |
| 15 | 持久化端口：表存储层（table schema/CRUD/filter/capability） |
| 16 | 旧 Postgres 实现全部删除（代码、pg 依赖、方言分支） |
| 17 | Actor：capability 分级、分步实现；本轮只做 CF/DO adapter |
| 18 | 端口层从零重写；`origin/rebuild` 仅只读参考，不复制代码 |
| 19 | 包结构：`ports` + `adapters/{sql,storage,kv,vector,analytics,ratelimit,captcha,realtime,scheduler,email,push}` + `platforms/*` |
| 20 | 1.0 落地全部端口与 Cloudflare adapter；单 D1 链路先行，Node/CloudBase 后续 |

### 2.2 目标环境

| # | 决策 |
|---|---|
| 21 | Node + SQLite 单实例优先验证；保留多实例/Redis/Postgres 扩展位 |
| 22 | CloudBase 目标：SQL DB + 云函数 + COS；数据库以 PG 模式为主（MySQL 新启用已停止） |
| 23 | Node 首版：本地 FS + SQLite KV + 进程内限流 |
| 24 | Cloudflare 继续作为一等 adapter，与 Node/CloudBase 并列 |
| 25 | Docker 最终切换到原生 Node runtime，逐步淘汰 workerd/Miniflare；本轮保留现有路径 |
| 26 | CloudBase Live/Rooms：新增 `PubSubPort`，优先 PG LISTEN/NOTIFY；无 PubSub 时按 capability 禁用/降级 |
| 27 | 文档站保留并完整重写受影响的 88 页 |
| 28 | 交付：单 `flarebase` Git 包；内部 workspace 包随包交付；平台 SDK 作为 optional peer dependency |
| 29 | 版本 1.0.0；CHANGELOG 标记 breaking change |
| 30 | 原实施分支 `lean-core` 已合入 `master`，后续开发以 `master` 为基线 |

### 2.3 已否决

- 多包交付 / 多 Git 仓库 / registry 多包：安装与发布复杂度过高，回到单包交付。
- 保留旧 Postgres 实现：与旧 namespace/provider 模型耦合，按新端口重写。
- 复用 `origin/rebuild` 代码：仅作只读参考，全部从零重写。

### 2.4 新部署与发布边界

- 不做旧版兼容层。1.0 首次部署必须使用独立的 Cloudflare 资源或 Docker 数据卷；部署流程检测到 0.5 资源或卷时，在写入前拒绝，不自动转换或清理。0.5 可以独立运行。1.0 重部署或重建 Docker 容器时，应继续使用该 1.0 部署自己的持久化资源；`destroy` 只操作当前部署拥有的资源。
- Cloudflare 业务、认证和控制共用的 D1 必须由 FlareBase CLI 在首次部署时创建，并把 D1 ID 及部署归属记录到 manifest；不接管预建库，即使为空也不接管。重部署只能按该部署的归属记录复用 D1，不能按名称认领现有库。此约束不改变自定义 KV/Vectorize 的配置范围。
- D1 创建返回有效 ID 后，CLI 立即持久化待完成的部署归属记录，再执行后续部署步骤。后续失败时保留记录；重试只在当前账号、部署标识和记录的 D1 ID 与远端核验一致时自动续跑，并在部署成功后完成归属登记。发生远端创建结果未知、归属记录缺失或核验不一致时停止，不按名称认领。
- Worker 及框架托管的 R2、KV、Vectorize 和 Turnstile 同样按账号、部署标识和可核验的资源身份登记。首次部署遇到现有但未登记的同名资源时，在绑定或改写前停止；重部署和 `destroy` 只操作已确认归属的托管资源，不根据 Wrangler 配置或名称补认领。显式配置的外部 KV/Vectorize 只绑定，不归入托管删除清单。具体各类远端核验与失败测试在 Phase 4 实现。
- Docker 首次安装只在新卷或尚未写入数据的独立卷初始化，并写入部署归属和数据格式标记；同一部署重建容器时凭匹配的标记复用。已有数据但归属缺失或不匹配时，在初始化前拒绝，不根据路径或卷名推定归属。
  正式入口将独立持久卷挂载在 `/data`，以 `.flarebase-docker-volume.json` 比对原环境文件里的 `FLAREBASE_DOCKER_DEPLOYMENT_ID`。CLI 首次生成部署 ID，原生 Docker / Compose 需显式提供；`--replace` 在删除现有容器前只读核验原卷，不能借此切换卷。
- 1.0 的 `SERVICE_KEY` 与配置中的 Service Key 按部署重新签发，不复制旧密钥。`serviceKeys.keys[].constraints` 中出现旧 `env` 或 `tenant` 时，在配置校验或启动时拒绝，不得静默剥除；保留 `expiresAt`、`ipCidr` 和安全策略 `release`。部署输入不再使用内置的开发/发布环境文件名，见 §2.5。
- 不要求灾难恢复演练通过才发布。文档明确不再提供框架级备份/导出，灾难恢复由部署方负责；Miniflare 跨进程和 Docker 同卷重建的持久性仍是发布门槛。托管资源开通、归属、失败续跑和销毁以模拟 Cloudflare API 验收，不要求访问真实账户。

### 2.5 部署配置输入

一份发布物可以部署多次，每次由启动器或部署平台提供该实例的变量、密钥和独立的持久化资源。应用不辨认开发、预发、生产等阶段名；CLI 也不自动发现项目根目录的环境文件。仓库和脚手架只发布一份不含凭据的 `.env.example`，它不是运行输入。不同部署可从这份模板分别填值，不共用密钥。

- **入口职责**：`dev`、`deploy`、Docker CLI 和 portable launcher 接受显式选择的配置来源，遵守各自的运行/控制凭据隔离；不探测或合并项目的 `.env`、`.env.local`、`.env.development`、`.env.release` 或项目根目录的 `.dev.vars`。显式路径不存在或无法读取时不得回退到其他文件。Wrangler 工作目录中生成的 `.dev.vars` 仍可作为传输实现，不是用户配置来源。
- **管理端**：本地 sidecar 不再提供 OAuth 环境目标；只有启动时明确指定了可写入的文件，才可保存受该文件管理的 OAuth 设置。进程变量或平台密钥不由 Dashboard 回写。Project Info 显示当前实例的能力，不用本地编辑能力推断部署阶段。
- **不变的安全边界**：CLI/适配器拥有运行时信任标记，部署方不能将它当作阶段参数；`release` 仍控制缺省访问策略。Cloudflare Secret 应与对应 Worker 版本一起提交；D1 和 Docker 卷的归属校验以及拒绝旧 Service Key 约束不因改名或换入口而削弱。

实施与验收：

- [x] 仓库、CLI 打包及 `init` 统一使用 `.env.example`，模板保持空密钥、不覆盖已有模板；文档入口引用同一份模板。
- [x] 本地 `dev` 和 Docker CLI 在已存在的显式文件中补齐缺项，不覆盖已有值；不指定文件时不创建隐式凭据文件。Cloudflare 延续由部署流程管理、与 Worker 版本绑定的密钥，不从本地开发输入复制。
- [x] 改造各入口和 sidecar；移除部署命令跨开发/发布文件扫描和复制 OAuth 凭据的逻辑。本地、Docker 和候选包测试改为显式提供配置。
- [x] 验证隐式文件不被读取、显式配置覆盖正确且不会串用、缺失输入会报错、导出部署包不包含显式配置的密钥。覆盖 Miniflare、管理端同源转发、Cloudflare dry-run / 资源模拟测试和 Docker 同卷重建，不访问真实 Cloudflare。

## 3. 目标架构

```text
业务代码 / SDK / HTTP
        │ 只依赖 ports
        ▼
packages/ports
  RuntimePort / DatabasePort / AuthPort / StoragePort / KvPort /
  VectorPort / AnalyticsPort / RateLimitPort / CaptchaPort /
  ActorPort / PubSubPort / SchedulerPort / EmailPort / PushPort /
  AssetsPort / DeployPort
  + capability 声明 + conformance 契约测试

        │
        ├── adapters/sql          D1（本轮）/ SQLite（Node）/ PostgreSQL（CloudBase PG）
        ├── adapters/storage      R2（本轮）/ FS（Node）/ COS（CloudBase）
        ├── adapters/kv           CF KV（本轮）/ SQLite KV（Node）/ PG 表（CloudBase）
        ├── adapters/vector       Vectorize（本轮）/ pgvector（后续可选）
        ├── adapters/analytics    Analytics Engine / SQLite-Logs（本轮）
        ├── adapters/ratelimit    CF binding（本轮）/ 内存（Node/CloudBase）
        ├── adapters/captcha      Turnstile（本轮）
        ├── adapters/realtime     DO（本轮）/ Node Actor / CloudBase WebSocket+PubSub
        ├── adapters/scheduler    CF cron/DO alarm（本轮）/ node-cron / CloudBase 7-field timer
        └── adapters/email, push  现有 provider 包装

        ▼
packages/platforms/cloudflare  preset（本轮）
packages/platforms/node        preset（后续）
packages/platforms/cloudbase   preset（后续）
```

### 3.1 配置与入口

- `flarebase.config.ts` 保持平台无关：
  `database`、`auth`、`room`、`storage`、`functions`、`kv`、`vectorize`、`plugins`、`serviceKeys`。
- `database?: { tables?: Record<string, TableConfig> }`：表级 schema、access 和 migration 仍属于 `TableConfig`；省略 `database` 或 `tables` 表示没有项目自定义业务表，不影响认证初始化。一次部署只有一个数据库绑定 `DB`，不是配置中的可选 provider。
- 平台选择在项目入口 / CLI target，由 `platforms/cloudflare()` 等 preset 组装适配器。
- 单包交付：adapters/platforms 是内部 workspace 模块，随 `flarebase` 包交付；平台 SDK 为 optional peer dependency。
- 领域代码不出现 `D1Database`、`R2Bucket`、`DurableObjectNamespace`、`KVNamespace` 等平台类型。

### 3.2 端口草案（首版）

| 端口 | 职责 | CF 实现 | Node 实现 | CloudBase 实现 |
|---|---|---|---|---|
| `RuntimePort` | now / uuid / waitUntil / client IP / region / proxy trust | Workers runtime | Node HTTP server | 云函数 context |
| `DatabasePort` | 表 schema/CRUD/filter/分页/原子单表 batch；capability：search/relations | D1 adapter | SQLite | PG 模式 |
| `AuthPort` | users/sessions/identities/tokens/mfa/passkeys/admins/oauthState | DB + AuthDO | SQLite | PG |
| `StoragePort` | object CRUD / metadata / signed URL / multipart | R2 | 本地 FS | COS |
| `KvPort` | get/put/delete/list/ttl | CF KV | SQLite 表 | PG 表 |
| `VectorPort` | upsert/query/delete | Vectorize | 可选 pgvector | 可选 |
| `AnalyticsPort` | event/query/log | Analytics Engine | SQLite/Logs | PG/云日志 |
| `RateLimitPort` | 计数/窗口 | CF Rate Limiting | 进程内 | 进程内/PG |
| `CaptchaPort` | verify | Turnstile | 可选 | 可选 |
| `ActorPort` | 单写者状态 / 连接 / alarm / hibernation capability | DO | 进程内 + SQLite | 云函数 WebSocket（能力受限） |
| `PubSubPort` | 跨实例广播 | DO/BroadcastChannel（按需） | 进程内/Redis（后续） | PG LISTEN/NOTIFY |
| `SchedulerPort` | cron 注册/触发 | CF cron / DO alarm | node-cron | 7-field timer |
| `EmailPort` | 发送邮件 | 现有 provider | 现有 provider | 现有 provider |
| `PushPort` | FCM | 现有 FCM | 现有 FCM | 现有 FCM |
| `AssetsPort` | 静态资源 | ASSETS | FS | COS/CDN |
| `DeployPort` | 资源开通/销毁/发布 | wrangler/CF API | Docker/Node | tcb CLI/API |

### 3.3 WebSocket / Live / Room channel 契约

- 表频道：`dblive:<table>`
- 文档频道：`dblive:<table>:<docId>`
- 自定义频道：`dblive:$presence:<channel>`、`dblive:$broadcast:<channel>`
- 文档频道沿用 §3.4 的记录 ID 约束；表名不得以 `$` 开头。
- 写入引起的 Live 事件只在写入提交后发出；失败或回滚不发事件。Live 是在线通知，不提供持久化事件日志、游标或历史重放；断线重连后重新查询，以数据库状态为准。
- Room DO 名：`room:<roomId>`；单房间类型，配置为 `room`。
- CloudBase 后续验证：跨实例广播需要 `PubSubPort`（如 PG LISTEN/NOTIFY 或 Redis），但广播不提供 Room 的单写者、状态存储或定时唤醒。只有相应语义验证通过，才开启 Live/Rooms 对应 capability。

### 3.4 表 API 与批处理契约

| 方法 | 路径 | operationId |
|---|---|---|
| GET | `/api/db/tables/{table}` | `dbListRecords` |
| POST | `/api/db/tables/{table}` | `dbInsertRecord` |
| GET | `/api/db/tables/{table}/{id}` | `dbGetRecord` |
| PATCH | `/api/db/tables/{table}/{id}` | `dbUpdateRecord` |
| DELETE | `/api/db/tables/{table}/{id}` | `dbDeleteRecord` |
| GET | `/api/db/tables/{table}/count` | `dbCountRecords` |
| GET | `/api/db/tables/{table}/search` | `dbSearchRecords` |
| POST | `/api/db/tables/{table}/batch` | `dbBatchRecords` |
| POST | `/api/db/tables/{table}/batch-by-filter` | `dbBatchByFilter` |

- `database.tables` 是业务表清单，包含通过校验并合并的插件表。通用 CRUD、计数、搜索、批处理、schema、关系展开和 Live 均使用此清单，不从物理库枚举补齐。管理员和 Service Key 同样不能通过这些入口访问内部表；认证和系统管理使用专用接口。表名的 `_` 前缀保留校验是额外防线，不是权限边界。
- 单条、列表和搜索支持 `expand=field1,field2`，最多 5 个已声明引用的字段，只展开一层。关联记录单独按目标表授权；Service Key 还须具备目标表的读取 scope；内部表不参与。空引用、找不到记录或无权读取均返回 `null`。展开在源表授权之后、字段投影和响应字节计量之前，不改变分页与总数。
- 记录 ID 不得包含 `:`。`count` 和 `search` 保留给固定表操作路径；不重命名这些路径，写入这两个 ID 返回 `400`。
- 列表、搜索和计数只计算通过读取规则的记录，字段投影在规则之后执行。搜索默认按 ID 排序，不公开根据全表索引计算的相关性分数。若无法在读取规则预算内计算精确结果，返回 `503` 并提示缩小过滤范围，不返回部分计数。
- 单条更新和删除在提交时再次检查用于授权的记录快照；如果记录已变化，返回 `409`，不使用过期的授权结果执行写入。
- 新表 API 和管理端数据库 API 收到 `?instance` 或 `?dbKey` 返回 `400`，指出参数已移除；不把请求改写成单库操作。旧路由不提供兼容转发。
- `batch` 在同一表内原子提交插入、更新和删除；任一写入失败时全部回滚。超过单批可提交上限时，在写入前拒绝，不静默拆批。
- Upsert 复用正式 POST 表/批处理路由的 `?upsert=true`，只允许可信服务端上下文或有目标表写权限的 Service Key；普通客户端即使通过 insert/update Rules 也不能调用。默认按 `id` 匹配，也支持配置为唯一的标量字段；单条返回 `{ item, action }`，批量仅接收 `inserts`，按输入顺序返回 `results`。原子提交，发生记录变化或唯一约束冲突时返回 `409`，不换分支重跑 hooks。
- `batch-by-filter` 只处理按行授权通过的记录，不返回被跳过记录的 ID 或数量；全部跳过时与没有匹配记录的结果一致。获准记录超过单批上限时返回 `400` 并提示缩小过滤范围，不修改任何记录，不截断或返回续处理标记。在上限内，获准写入原子提交；任一写入失败则整批回滚。并发变化使预读授权不再成立时，不得继续使用过期的授权结果提交。
- 单批上限为 100 项。混合批处理按插入、更新、删除合计，且 ID 不可重复；按筛选批处理只计算授权通过的行。请求 JSON 上限 1 MiB（超限 `413`）；物化写入数据与授权快照合计上限 8 MiB（超限 `400`）。
- 保留 `searchRelated` 作为受信任的服务端函数/插件内部能力，接入单 D1；不新增公开 HTTP 路由、OpenAPI operation 或公开 SDK 方法。参与查询的表及关系均须通过业务表清单和现有服务端授权边界。

### 3.5 单 D1 内部表与初始化

| 所属 | D1 内部表 | 初始化及处置 |
|---|---|---|
| 认证与管理认证 | `_auth_meta`、`_users`、`_sessions`、`_users_public`、`_admins`、`_admin_sessions`、`_email_index`、`_oauth_index`、`_anon_index`、`_phone_index`、`_passkey_index`、`_oauth_accounts`、`_email_tokens`、`_mfa_factors`、`_mfa_recovery_codes`、`_webauthn_credentials`、`_webauthn_challenges`、`_auth_challenges`、`_push_devices` | 认证 schema 负责；首次认证操作前确保初始化，即使没有业务表。旧认证 `_meta` 改名为 `_auth_meta`，不迁旧数据。 |
| 业务 schema 与搜索 | `_meta`、由业务表生成的 FTS 辅助对象 | 业务 schema 初始化负责。FTS 对象不是业务表：生成前检查命名冲突，不进入通用接口的业务表清单。 |
| 业务响应分页 | `_flarebase_response_cursors` | 保留，由 D1 分页存储按需创建。 |
| 单表原子批处理 | `_flarebase_batch_guard` | D1 adapter 按需在批事务内创建；成功提交后不存数据。批处理事务若发现授权快照已变化，约束失败使整批回滚。 |
| 定时投递 | `_scheduled_delivery_items` | 保留，由调度存储初始化，改用 `DB`。 |
| 托管 Turnstile 部署锁 | `_flarebase_deploy_leases` | 保留，由 CLI 在远端部署时初始化，使用已登记的 `DB`，不依赖 Worker 先启动。 |
| 废弃路径 | `_database_instances`、旧控制库的 `_meta`、`plugin_version:*` 记录、旧公开事务护栏 | 新库不建旧控制/实例元数据，不迁插件版本记录。单表原子批写若需内部护栏，在 Phase 2 随并发测试一并验证，不复活公开事务入口。 |

初始化以已确认归属的 `DB` 为目标。认证和业务 schema 独立、可重复初始化；各自只读写所属表，不共用初始化标记。Phase 1 需要认证与管理认证及业务 schema；其余按保留功能的切换顺序接入。Auth、Rooms、Live、Logs 的 DO 存储并非 D1 表，不随 `DB` 合并。适配器之外不暴露通用的 D1/任意 SQL 入口；§3.4 的业务表清单是公开表访问边界。

## 4. CF 依赖清单（Phase -1 盘点）

| 依赖 | 使用位置 | 端口 | 难度 |
|---|---|---|---|
| Workers fetch / waitUntil / request.cf | `server/src/index.ts`、middleware、runtime | RuntimePort | 低 |
| Durable Objects（AUTH / DATABASE_LIVE / ROOMS / LOGS） | `durable-objects/*`、index exports | ActorPort / PubSubPort | 高 |
| D1 | `d1-handler`、schema、auth、admin | DatabasePort | 中 |
| R2 | `routes/storage`、signed grants | StoragePort | 低 |
| KV（internal + user-defined） | websocket pending、`routes/kv`；旧 OAuth KV 回退已移除 | Runtime/KvPort | 低 |
| Vectorize | `routes/vectorize`、admin SDK | VectorPort | 中（CF only） |
| Analytics Engine | `lib/analytics-*`、admin analytics | AnalyticsPort | 中 |
| Rate Limiting binding | middleware、auth | RateLimitPort | 低 |
| Turnstile | captcha middleware、CLI provisioning | CaptchaPort | 低 |
| Workers ASSETS | admin/frontend assets | AssetsPort | 低 |
| `send_email` binding / Cloudflare Email | `lib/email-provider` | EmailPort | 低 |
| CF API / wrangler / Miniflare | `cli/deploy`、`destroy`、`runtime-scaffold`、Docker | DeployPort | 中 |
| AuthDO（OAuth state） | `routes/oauth` 通过 `OAuthStatePort` 使用 Cloudflare Actor adapter | AuthPort / ActorPort | 中 |

## 5. Node / CloudBase 能力矩阵

| 能力 | Cloudflare | Node（首版） | CloudBase（PG 模式） |
|---|---|---|---|
| 数据库 | D1 | SQLite | PostgreSQL |
| 事务 | D1 batch / DO | SQLite | PG 事务 |
| FTS | SQLite FTS | SQLite FTS | PG trigram（可选） |
| 存储 | R2 | 本地 FS | COS |
| KV | CF KV | SQLite 表 | PG 表 |
| Vector | Vectorize | 可选 pgvector | 可选 |
| Analytics | Analytics Engine | SQLite/Logs | PG/云日志 |
| Rate limit | CF binding | 进程内 | 进程内/PG |
| Captcha | Turnstile | 可选 | 可选 |
| Realtime | DO WebSocket | 单进程 WebSocket | HTTP 函数 WebSocket + PubSub |
| Room | DO | 单进程 Actor | 函数实例隔离，需 PubSub |
| Scheduler | CF cron / DO alarm | node-cron | 7-field timer（每函数最多 10 个） |
| Background tasks | waitUntil | inline | inline（无 waitUntil） |
| 部署 | wrangler / CF API | Docker/PM2 | tcb CLI/API |

CloudBase 关键限制（已核对官方文档）：

- MySQL 新启用自 2026-10-20 起关闭；新环境用 PG 模式；存量 MySQL 不迁移。
- PG 模式仅新建环境；不支持实时数据库 `watch()`、传统安全规则。
- WebSocket：一条连接对应一次函数调用，一个实例同时只处理一条连接；实例内存不跨连接共享；无 alarm/hibernation；空闲超时 10–7200s；消息 256KB；单连接 10 请求/秒；建议 30s 心跳。
- 定时器：7 段 cron，每函数最多 10 个触发器。

## 6. 包结构（单包交付）

```text
packages/ports                  端口接口 + capability + conformance
packages/adapters/sql           D1 / SQLite / PostgreSQL（后续）
packages/adapters/storage       R2 / FS / COS（后续）
packages/adapters/kv            CF KV / SQLite / PG 表（后续）
packages/adapters/vector        Vectorize / pgvector（后续可选）
packages/adapters/analytics     Analytics Engine / SQLite/Logs
packages/adapters/ratelimit     CF / 内存 / PG（后续）
packages/adapters/captcha       Turnstile
packages/adapters/realtime      DO / Node Actor / CloudBase（后续）
packages/adapters/scheduler     CF cron / node-cron / CloudBase timer（后续）
packages/adapters/email         Email providers
packages/adapters/push          FCM
packages/platforms/cloudflare   preset（本轮）
packages/platforms/node         preset（后续）
packages/platforms/cloudbase    preset（后续）
packages/server                 领域路由；只依赖 ports
packages/cli                    平台感知的 deploy/destroy/pack/docker
```

- `pnpm-workspace.yaml` 增加 `packages/adapters/*`、`packages/platforms/*`。
- 单 `flarebase` 包通过 bundle 包含内部 workspace 模块；平台 SDK 为 optional peer dependency。
- 只有导入对应 preset 时才需要安装平台 SDK。

## 6.5 Room 依赖分析

### 规模

- 服务端：`routes/room.ts` 638 + `rooms-do.ts` 1301 + `room-runtime-base.ts` 2505 + `room-runtime.ts` 14 + `room-monitoring.ts` 97 ≈ 4.6k 行。
- Shared：Room 类型/校验/规范化约 310 行。
- SDK：web `room.ts` 2002 + `room-connection-lifecycle.ts` 161 + `room-collab-core.ts` 878 + RN `room.ts` 1852 ≈ 4.9k 行；另含 client 方法、generated API、类型与 smoke。
- 测试：19 个 server room 测试文件约 5k 行；SDK web/RN unit/e2e；CLI 模板/部署测试。
- 文档：49 个文件提及 Room；`docs/docs/room/*` 15 页约 3.7k 行 + `api/room.md` + 配置/架构/指南。

### Room 的对外依赖（Room → X）

| 依赖 | 内容 | 关键位置 |
|---|---|---|
| 平台运行时 | `DurableObject` 基类、`WebSocketPair`、`ctx.acceptWebSocket`、`serializeAttachment`、`webSocketMessage/Close`、`ctx.storage`、`ctx.storage.setAlarm`、`alarm()`、`ctx.waitUntil` | `room-runtime-base.ts:20,488-649,722-726,1602-1658,2454-2473` |
| Worker/DO 绑定 | `ROOMS` DurableObjectNamespace；DO class 静态导出与 wrangler migration | `types.ts:11`、`index.ts:11`、`bench-entry.ts:8`、wrangler 配置 |
| 认证/会话 | JWT、AuthContext、`isAuthSessionActive`、`AUTH` DO、`AUTH_DB`/`AUTH_POSTGRES`；匿名 Room auth payload | `room-runtime-base.ts:39-44,975,1046,2094-2120` |
| Handler 上下文 | `buildFunctionContext` 注入 `admin.db(namespace,id)`、`admin.push`、`admin.broadcast`；依赖 `DATABASE`/`AUTH`/`AUTH_DB`/`KV`/SERVICE_KEY/workerUrl | `room.ts:119-145`、`room-runtime-base.ts:1541-1563` |
| 数据库 | Room hooks/access 通过 `admin.db` 读写表；依赖 DB namespace 路由 | `shared/config.ts:1001-1025`、`functions.ts` |
| Database Live | `admin.broadcast` → DatabaseLiveDO `/internal/broadcast` 或 `/api/db/broadcast` | `functions.ts:1329-1363` |
| Push | `admin.push` → `/api/push/*`；token 存储位于 AUTH_DB | `shared/config.ts:1019-1022`、`functions.ts:2237+` |
| KV | pending WebSocket slot `ws:room:pending:<ip>`；monitoring snapshot `monitoring:room:<room>` | `websocket-pending.ts`、`room-monitoring.ts` |
| 限流/IP | 全局 rate limit middleware；DO 内 action/signal/admin 限流；`getTrustedClientIp` | `room-runtime-base.ts:153,2204-2213`、`client-ip.ts` |
| 配置 | `rooms[namespace]` 的 access/hooks/state/handlers/public/runtime/limits | `shared/config.ts:1093-1286` |
| 分析/日志 | `route-parser` category `room`、target1 roomNamespace；dashboard logs 的 `room` 分类 | `route-parser.ts:357+`、`dashboard/routes/logs` |
| SDK 协议 | WebSocket、token refresh、core subscriptions/errors、connection lifecycle、collab core | `web/src/room.ts`、`room-collab-core.ts`、RN `room.ts` |

### 依赖 Room 的组件（X → Room）

| 组件 | 依赖方式 |
|---|---|
| `shared/config.ts` | Room 类型、校验、规范化、`getRoom*` helpers、config exports |
| `server/index.ts` / `bench-entry.ts` / `types.ts` | 导出 `RoomsDO`、`ROOMS` 绑定 |
| `server/routes/room.ts` / `room-runtime.ts` / `room-monitoring.ts` | Room HTTP/WS 路由、DO 解析、KV 监控 |
| `server/routes/admin.ts` | 监控/概览合并 Room 统计（`fetchRoomMonitoringStatsFromKv`） |
| `server/lib/route-parser.ts` | 分析事件分类 `room`、namespace/roomId 目标 |
| `server/lib/functions.ts` | 为 Room handlers 提供 `admin.db/push/broadcast` |
| `server/lib/auth-session-authority.ts` | Room 会话权威校验 |
| `server/_functions-registry.ts` / `cli/lib/function-registry.ts` | `keepBundled` 导入 `RoomsDO`，确保 DO class 被打包 |
| `cli/commands/init.ts` | 生成 `rooms` 配置模板（当前模板调用已不存在的 `room.broadcast`，需修） |
| `cli/commands/deploy.ts` | `RESERVED_TOP_KEYS` 含 `rooms`；部署配置校验 |
| `cli/lib/deploy-shared.ts` / `runtime-scaffold.ts` | `ROOMS` DO 绑定、`RoomsDO` migration class |
| `cli` 的 pack/docker/destroy/tests | DO class/binding/manifest 断言 |
| `wrangler.test.toml` / `wrangler.bench.toml` / `flarebase.test.config.ts` | `ROOMS` 绑定与多 namespace 测试配置 |
| `dashboard/routes/logs` | `room` 日志分类筛选 |
| `dashboard/routes/monitoring` | 间接展示 admin 监控合并后的 Room channelDetails |
| `sdk/web` / `sdk/react-native` | `client.room(namespace, roomId)`、getRoomMetadata/Summary/Summaries/checkConnection、Room types、generated API、unit/e2e、README/llms |
| `tools/sdk-codegen` / `tools/smoke-gen` | EXCLUDED_OPS、room query 样例、generated smoke |
| `openapi.json` / snapshot | Room 5 个 operation、请求/响应 schema |
| docs/specs/tests | 49 个文档文件、19 个 server 测试、SDK/CLI/dashboard 测试、验收记录 |

### Namespace 与 CF 耦合点

- Namespace：`config.rooms[ns]`、`?namespace=`、DO 名 `namespace::roomId`、`this.namespace`、`RoomServerAPI.namespace`、`RoomSummary.namespace`、`RoomConnectDiagnostic.namespace`、SDK 方法签名/URL/body、monitoring key、route-parser target1、smoke 样例、文档。
- CF：DO 基类/绑定/hibernation/alarms/storage/waitUntil、Worker `ExecutionContext`、KV、全局 rate limit、client IP、Miniflare/workerd 测试、wrangler DO classes/migrations。

### 本轮裁剪对 Room 的影响

1. 单房间类型：`rooms` → `room`；路由仅 `id`；DO 名 `room:<roomId>`；runtime 配置查找去掉 namespace；监控键/响应字段/SDK 方法/生成 API/文档同步。
2. `admin.db(namespace,id)` → `admin.table`；`RoomHandlerContext`/`RoomDbProxy` 更新。
3. AUTH_DB/CONTROL_DB 合并：`isAuthSessionActive`、handler 上下文改唯一 `DB`；push token 同库。
4. Database Live 保留：`admin.broadcast` 继续存在；端口化后走 `PubSubPort`。
5. KV/Vectorize 保留：pending/monitoring 走 `KvPort`。
6. ActorPort/PubSubPort：CF 用 DO；Node 单进程 Actor；CloudBase 需 PG NOTIFY/Redis；能力不足时 Live/Rooms 降级/禁用。
7. 现有 bug：`init` 模板的 `room.broadcast('PONG', ...)` 与 `RoomServerAPI` 不匹配，应在 Room 改造时修正为 `sendMessage`。

### Room 改造顺序

1. Phase 1：先跑通单 D1 链路，保留现有 Rooms DO 行为，不要求首条链路先实现 Actor/PubSub。
2. Phase 2：接入 ActorPort/PubSubPort/KvPort 的 Cloudflare adapter；shared 单 `room` 配置；路由/DO/runtime/监控/响应去 namespace；handler `admin.table`。
3. Phase 3：SDK web/RN/generated API/smoke/types；`room(roomId)` 与 Room helper。
4. Phase 4/5：CLI 模板/DO class/部署校验；dashboard logs/monitoring；docs/tests。
5. Phase 7+：Node/CloudBase Actor/PubSub adapter；capability 降级与 conformance。

## 7. 功能裁剪清单

### 7.1 shared / config

- `databases` → `database`；删 `DbProvider`/`AuthDbProvider`/`provider`/`connectionString`/`instance`/DB 级 access/`admin.instances`/`upPg`。
- `rooms` → `room`；单房间类型。
- 插件删 `dbBlock`/`provider`/migration。
- Service Key 删 `env`/`tenant`；保留 `expiresAt`/`ipCidr`/`SERVICE_KEY`。
- 删 `config.d1`；保留 `kv`/`vectorize`。
- `_` 表名保留校验；业务/插件表禁止 `_` 开头；按 §3.4 生成业务表清单。
- `MigrationConfig.upPg` 删除；schema migration 保留。

### 7.2 server / runtime

- 抽 `runtime-config`（`parseConfig/setConfig`）出 `do-router`。
- `types.ts`：唯一 `DB`；删 `AUTH_DB`/`CONTROL_DB`/`DATABASE`/`AUTH_POSTGRES`；保留 `AUTH`/`DATABASE_LIVE`/`ROOMS`/`LOGS`。
- Auth：D1 only；`resolveAuthDb` 用 `DB`；`_meta` → `_auth_meta`；删 PgAuthDb/AUTH_PG_SCHEMA/PG DDL。
- Control：删 `control-db.ts`、`_database_instances` 及旧 `CONTROL_DB` 的 `_meta` 记录；保留 `_scheduled_delivery_items`，改用唯一 `DB`。不要将旧控制库的 `_meta` 与新库的业务 schema `_meta` 合并。
- 删 `DatabaseDO`、`do-sql`、`do-retry`、`postgres-*`、`pg`、`provider-aware-sql` PG 分支、`response-cursor-store` PG 分支。
- `d1-handler`/`d1-schema-init` 收敛为单库 adapter 实现。
- 公开表 API 收敛为 §3.4 的 9 个 operation；DB 级隔离移除，保留表级访问规则。
- 删 `/api/db/transact`、`/api/sql`、`/api/d1`、`/admin/api/data/namespaces/*`、admin SQL/backup/export。
- `/api/schema` 扁平；`/api/db` live 用 `table`/`docId`；`/api/room` 仅 `roomId`。
- 保留 `/api/kv/{namespace}`、`/api/vectorize/{index}`。
- Live channel 新格式；Room DO `room:<roomId>`。
- 插件无前缀；全局重名校验；删 plugin migration。
- Push 设备令牌只读写唯一 `DB` 的内部表 `_push_devices`；移除旧 `shared` 业务表镜像与 KV 令牌回填，既有投递日志仍在 KV 保留 24 小时。
- `route-parser`/analytics 改新表路径。
- 函数/插件上下文统一 `admin.table()`；删 `admin.sql`/`admin.d1`/`admin.db`。

### 7.3 删除功能

- **backup/export**：删 `routes/backup.ts`、admin backup/export、`namespace-dump.ts`、CLI backup/export、dashboard backup 页、release smoke backup、`AUTH_BACKUP_TABLES`、文档。
- **SQL/事务**：删 `routes/sql.ts`、`adminExecuteSql`、`TableSqlTab`、SQL 页面/编辑器、transact 路由/结果类型/DO 分支、SDK `sql/transact`、文档/测试/smoke。
- **D1 代理**：删 `routes/d1.ts`、admin D1 client、plugin D1 proxy、`d1:database:*` scope、native D1 文档。
- **插件 migration**：删 `plugin-migrations.ts`、`plugin-migration-routing.ts`、plugin_version、CLI 升级路径、文档。

### 7.4 SDK / 生成物

- core：`table.ts` 单库化；`client.table()` 返回 `TableRef`；删 `DbRef`/`ContextManager`/`TableSqlExecutor`/`sql()`/`transact()`。
- web/RN：`client.table()`、`room(roomId)`、live parser 新格式、room helpers/字段去 namespace。
- admin：`admin.table()`、KV/Vectorize；删 `db/sql/transact/d1`。
- SSR：`client.table()`。
- auth-ui-react 不受影响。
- 重生成 `openapi.json` → codegen → generated；更新 `test-wrappers` EXCLUDED_OPS、`smoke-gen`、smoke、OpenAPI snapshot（203 条）。
- SDK unit/e2e、README/llms/JSDoc 全量迁移；CI 增加 generated diff 检查。

### 7.5 CLI / 部署

- 删 `backup`/`export`/`migrate`/`neon`；先拆 `deploy`/`dev`/`dev-sidecar` 对 migrator/neon/pg 的依赖。
- `deploy`：单 D1 + R2 + KV/Vectorize + DO(AUTH/LIVE/ROOMS/LOGS) + rate limiters；删 Hyperdrive/Postgres/Neon。
- `destroy`：单 D1；旧资源手工清理；manifest 去 hyperdrive。
- `runtime-scaffold`/`pack`/`docker`：单 `DB`；删 `DatabaseDO` class。
- `init` 模板、`config-editor`、`load-config`、`typegen`、`seed`、`schema-check`、`dev-sidecar` 单库化；`resetLocalDoState` → 重置 D1 state。
- 环境示例删 `DB_POSTGRES_*`/`AUTH_POSTGRES_*`；lockfile 去 `pg`；帮助文本更新。

### 7.6 管理端

- 删路由：`database/new`、`database/sql`、`backup`；删 `TableSqlTab`/`SqlEditor`/备份页/instance-discovery。
- schema store/API 扁平化；删 `waitForNamespaceReady`/namespace 分组。
- tables sidebar/ERD 去 namespace/provider/topology/+DB；保留 ERD 与 Open table。
- Settings：单 database 卡片；bindings 去用户自定义 D1。
- Overview：单 database；monitoring：新 channel、单 Room；logs 保留 Rooms 分类但去 namespace。
- Records/import 去 instanceId；RulesTab 去 namespace；SdkSnippets 改 `client.table()`；docs-links 更新。
- e2e `mockAdminApi`/live fixture/`wrangler.test`/test config 单库化。

### 7.7 文档 / CI / 测试

| 处置 | 页面与交付 |
|---|---|
| Keep | `database/migrations` 保留受控的表级 schema 迁移；`guides/backup-restore` 保留为操作方数据保护指南，不提供框架备份命令；Room 的状态、成员和动作契约保留。 |
| Rewrite | `database/create-database` 改为主 D1 初始化指南。client/admin SDK、`server/config-reference`、`server/service-keys`、`architecture/database-internals`、schema editor/navigation、相关 Room 示例、plugins、functions context、API、getting-started 和 data-isolation 改为单 D1、授权与资源归属边界。 |
| Delete | 移除 `server/raw-sql`、`server/native-d1-*` 页面、管理端 SQL 与备份工具入口，以及 CLI 中的 PostgreSQL/Neon 配置入口。 |

- 更新 `verify-m25`、`verify-sidebar-coverage`、`verify-admin-dashboard-docs`、`verify-home-copy`、`verify-oauth-docs`；处理 `onBrokenLinks='throw'` 入站链接。
- CI：删 Postgres service/`FLAREBASE_TEST_POSTGRES_URL`、`--docker-backup`、备份 smoke；更新 `wrangler.test/bench`、`flarebase.test.config.ts`、`vitest.unit`/meta/mutation。
- 归档 specs、更新 CHANGELOG/README、版本 1.0.0、Push 文档改为 FCM 单一通道。
- 测试迁移矩阵：server unit/integration、CLI、shared、SDK、dashboard unit/e2e/live、docs verify；删除功能对应测试直接移除，其余重写，不跳过。

## 8. 阶段计划

### Phase -1：分析（本文件）
- CF 依赖盘点、端口草案、目标矩阵、裁剪边界。
- 退出：本文件评审通过。

### Phase 0：契约冻结
- §2.4、§3.1、§3.3–3.5 冻结首条链路的资源归属、单库配置、公开表操作及内部表归属，§9 定义跨进程验收。
- 本地 D1 测到单语句 100 个绑定变量可用、101 个拒绝；底层一批可提交 500 条窄记录语句。对包含授权快照和返回记录的公开 API，采用 §3.4 的保守上限，并以正式 HTTP 路由测试 100 项提交、101 项拒绝、载荷上限和整批回滚。该测试不是云端部署验收。参见 [Cloudflare D1 限制](https://developers.cloudflare.com/d1/platform/limits/)。
- 退出：首条链路的设计可直接实施。批处理实测上限、远端资源核验和发布制品验收仍归后续阶段，不影响本地开工。

### Phase 1：单 D1 端到端链路
- [x] 抽出 `runtime-config`，保持 Worker 启动、CLI 生成的函数注册器、发布模式校验、开发模式配置覆盖与重载行为不变。
- [x] 分离认证 `_auth_meta` 和业务 `_meta`，验证两套初始化可以在同一 D1 上重复运行，且认证事务护栏不依赖业务元数据表。
- [x] 认证 D1 切到 `DB`，同步 CLI 创建配置和 Worker 测试绑定；不回退到 `AUTH_DB`，旧 D1 代理不能访问新主库。
- [x] 保留的定时投递和托管 Turnstile 租约改用主库 `DB`。
- [x] 在 `packages/ports`、`packages/adapters/sql` 和 `packages/platforms/cloudflare` 实现首条链路的读写端口；正式表读写通过 Cloudflare preset 使用且只访问 `DB` 上已配置的业务表。认证与业务 schema 在同一个 `DB` 独立初始化，旧路径留待 Phase 2 清理。
- [x] 在正式 Worker 入口实现 `POST /api/db/tables/{table}`（`dbInsertRecord`）和 `GET /api/db/tables/{table}/{id}`（`dbGetRecord`）；这两条路由只用唯一 `DB`，不转发到旧 namespace 路由，不走测试专用入口。
- [x] 本地 CLI scaffold 生成 `database.tables`；单库项目运行时 Wrangler 只有 `DB`，通过 HTTP 完成管理员初始化和登录、普通业务用户登录、正式表 API 写入。
- [x] 本地 smoke 停掉进程，用同一 1.0 持久化目录启动新进程；管理员无需重新初始化即可登录，普通用户重新登录后查回记录。使用无归属标记的旧开发目录会拒绝且不修改原数据。运行 `pnpm --filter @flarebase/cli... run build` 后执行 `node scripts/smoke-primary-dev.mjs`。
- 退出：shared/server 编译；首条链路测试通过。只完成构建或 dry-run 不算链路跑通。

### Phase 2：server API 收敛 + 功能删除
- [x] 正式列表和计数接到唯一 `DB`；按完整记录执行行级读取规则，再做投影、分页和计数。
- [x] 正式搜索复用列表授权、投影、分页和计数语义；验证配置索引、短词回退和索引异常时失败关闭。
- [x] 单条更新和删除经 DatabasePort 仅提交匹配已授权快照的记录；Worker 集成覆盖并发冲突、授权边界和字段操作。
- [x] 正式混合批处理和按筛选批处理经 DatabasePort 单次原子提交；Worker 集成验证批上限、权限过滤、约束失败和陈旧授权整批回滚。
- [x] `DatabasePort` 覆盖业务 schema 初始化和本地重命名、列表/筛选/分页、精确计数、全文搜索、关联查询、响应游标及管理端导入。D1 adapter 持有 SQL；路由保留行级规则、授权后分页/计数、投影及写后通知。需要索引的查询遇到损坏索引时返回错误，不回退全表扫描；关联查询只能访问配置目录中的表。全量本地 Worker、CLI 重启与恢复、仓库外候选 Git 包已通过，未部署到真实 Cloudflare。
- [x] 公开 `/api/schema` 只返回配置及插件清单中的表元数据，无 namespace。管理端 schema 仍随管理 API 扁平化。
- [x] 正式表写入经 PubSubPort 发布到无 namespace 的 Live 频道；Worker/WebSocket 验证行级授权、表和文档 fan-out、批次计数及失败不通知。自定义频道与表频道隔离。
- [x] 正式表写入提交后再执行应用及插件的 DB 触发器；单库触发元数据只包含 table/event。
- [x] 单库函数/插件上下文的 `admin.table()` 与内部 `searchRelated` 直连同一表处理器，不经过旧 namespace HTTP 路径。
- [x] 移除认证 PostgreSQL、旧认证字段迁移和 CLI 认证 Hyperdrive 配置；认证 schema 仅在当前 `DB` 内初始化，缓存按绑定隔离。
- [x] Push 注册、列表、元数据更新和清理只使用 `DB`；验证并发注册不会丢失设备、无效令牌报告不会删除替换后的令牌，旧 KV 数据不回填。
- [x] 移除独立 D1 SQL 代理：HTTP、OpenAPI、Admin SDK、函数及插件上下文均不再提供入口，配置拒绝旧 `d1:` Service Key scope。旧部署配置及多 D1 资源开通随后续 CLI 收敛移除。
- [x] 移除应用侧原生 SQL：`/api/sql`、SDK `sql()`、函数及插件的原生查询和 HTTP 回退已删除，配置拒绝旧 `sql:` scope；单库表操作和原子批处理继续使用内部 adapter。
- [x] 删除管理端任意 SQL 路由、独立控制台和表查询标签。现有本地 schema sidecar 通过仅限开发模式的签名重命名命令保留数据及失败回滚；单库模式的 schema editor 接入仍属于后续 CLI / 管理端收敛。
- [x] 删除公开跨表事务、SDK `transact()` 及 D1 / DO / PostgreSQL 执行分支。旧路径不转发且不产生写入；单表原子批处理保留，并继续验证冲突及约束失败时整批回滚。新库不创建旧跨表事务护栏。
- [x] 移除框架备份、恢复和业务表导出：HTTP / DO 入口、OpenAPI、SDK 生成物、CLI、管理端和旧备份发布 smoke 均已清理；移除只用于备份枚举的 `_database_instances`。保留导入和 seed；CLI 不自动搬迁旧 provider，灾难恢复由部署方负责。
- [x] 插件表、函数与应用共用无前缀命名；插件表只进主库清单，停用插件 provider/dbBlock；同名拒绝，插件定时投递标识保持不变。
- [x] Room 的 HTTP metadata 授权回调和 DO 回调使用同一个受信任的主 D1 表上下文；移除 Room 的旧数据库代理，内部表仍不可读写。
- [x] Room 服务端使用单一 `room` 配置和仅 `id` 的请求；DO 名和监控频道为 `room:<id>`。Web/RN Room 方法、OpenAPI、生成客户端和 smoke 已同步。
- [x] Room 路由与 actor 内的存储、定时唤醒、连接及恢复接入 Cloudflare ActorPort，DO 只负责绑定端口及转发运行时事件；连接预检与监控通过 KvPort，数据库 Live 待连接计数共用同一端口。
- [x] Functions、插件和认证/存储/定时回调的表访问统一走主 D1；删除 admin.db/context.db 和旧 DB transport，触发器不再携带 namespace/id。公开单库表操作与 Rules 模拟使用同一个 evaluator，只有布尔 true 才授权。
- [x] 移除 18 个旧 namespace 表操作及 namespace rules middleware；旧路径即使带合法 Service Key 也返回 404，不写入主库。显式写入保留 ID `count`、`search` 返回 400，批中出现时整批不写入。
- [x] 主 D1 单条与批量 upsert 仅开放给可信服务端和有表写权限的 Service Key。批量请求即使附带空的 `updates` 或 `deletes`，也拒绝且不写入。
- [x] 单条、列表和搜索支持主库关系展开；Worker 验证插件表、目标 Rules 和 scoped Service Key、内部表隔离、字段投影与响应字节计量。
- [x] 移除旧业务表 PostgreSQL 执行器、路由处理器、schema 初始化及 DDL 生成与响应游标 store；server/CLI 不再直接依赖 `pg`。
- [x] 删除旧 `DatabaseDO`、namespace D1 请求分流、DO SQL/retry/router 工具和对应 Worker/CLI 绑定。新模板不再注册该类，自托管部署生成器拒绝含旧类或旧业务 DO 绑定的配置，不改动原文件。
- [x] 删除 PostgreSQL 查询方言及旧 PATCH SQL 解析器；191 组 SQLite 查询的 SQL、绑定参数和计数 SQL 与清理前逐字节一致。
- [x] Live actor 仅接受扁平订阅和 `primary-publish`；移除内部 namespace 事件、批量事件和广播路径。旧授权附件不能恢复为新订阅；保留会话撤销、过滤、批次通知及自定义频道隔离。
- [x] 删除旧 provider 配置类型、Neon 实现和 Hyperdrive 绑定生成。共享配置拒绝 `databases`、`d1`、`upPg`；部署与销毁仍显式拒绝旧资源声明，不认领也不清理旧资源。
- [x] Cloudflare 部署及 dry-run 均拒绝没有显式迁移的破坏性变更，不提供重置。仅 `dev --reset-local-db` 可归档选中且归属可核验的本地 D1；运行中的同一状态槽禁止重置，KV、R2 和 DO 不受影响。
- [x] 移除插件自动安装和版本迁移、插件版本记录及旧控制库运行时绑定；保留插件和表级 schema migration。CLI 不开通或销毁旧控制库。
- [x] 管理端业务表 API（表清单/schema/记录/导入/规则测试）使用主库清单，拒绝旧选择器并删除实例发现 API；Overview/Settings 消费单库摘要。开发态签名重命名也只访问本地 DB。
- 退出：server unit + targeted integration；OpenAPI 可生成。

### Phase 3：SDK / 生成物
- [x] JS core/admin/web/RN/SSR 表访问统一为扁平 `table()`；删除 `DbRef` 和 namespace context，生成物、OpenAPI 快照及 smoke 已同步。表与文档 Live 频道不带 namespace。
- 退出：SDK build/test；generated diff 为空；sdk-e2e 通过。

### Phase 4：CLI / 部署
- [x] CLI 不注册旧 `backup`、`export`、`migrate`、`neon` 命令；保留表级 `migration`、seed 和 typegen。已认证本地管理员访问旧 Neon sidecar 写入路径仍返回 404，且不会改动项目配置。
- [x] `dev`、`pack`、`docker build` 只生成一个本地 `DB` 绑定；拒绝旧 `databases` / `d1` 配置和非 CLI 管理的 Wrangler D1 / Hyperdrive 声明。真实 CLI 验证拒绝旧 dev 配置时不生成密钥或修改旧状态；本地进程重启和 Docker 同卷重建均通过。
- [x] Seed 只访问正式单库表 API，不再接受 namespace / instance 选择器。`--reset` 先读取通过授权的记录，再在单表原子批次删除；超过 100 条、不完整或删除失败均阻止对该表继续插入。真实本地 Worker 通过 seed / reset 烟测。
- [x] typegen 使用与 Worker 相同的主表清单；配置求值失败直接报错，不再用 regex 推断旧 DB blocks。Schema lock v3 记录扁平表及迁移版本，不采纳旧/损坏锁；dry-run 不改锁，部署成功后才写入。
- 在 Phase 1 已可运行的 scaffold 上完成单 D1 生命周期、旧 provider 依赖拆解、发布模板、环境和 lockfile。
- [x] 主 D1：创建前持久化意图，创建返回后持久化 ID；首部署在 Worker 上传前失败时可凭待完成记录续跑，完成后写入 manifest。已有但未登记的库、预建 ID、未知结果、账号/Worker 不一致均拒绝；`destroy` 只接受已完成记录并在远端核验 ID 和库名。已覆盖模拟失败与 CLI 本地 dry-run，未触及真实 Cloudflare。
- [x] KV：托管绑定逐个持久化创建意图和返回 ID；核验账号、Worker、ID 和名称后才能复用或删除。显式外部 ID 只绑定，不进入托管删除清单；Dashboard 销毁也会先核验 D1 和 KV。已通过模拟远端测试。
- [x] Vectorize：托管索引另核验创建时间和归属标记，名称相同但创建记录不同则拒绝复用或删除；外部索引仅按指定名称绑定，不进入托管删除清单。CLI 和 Dashboard 已用模拟 Cloudflare 响应验证。
- [x] R2：创建前记录意图，创建响应中的创建时间和地域与账号、部署绑定一起持久化；同名重建或地域不符不复用、不删除。CLI 和 Dashboard 直连已核验的 Cloudflare 桶，停止按 Worker URL 或运行时 STORAGE 绑定清空数据。CLI 默认不清空对象，显式 `--purge-storage` 才启动清空任务；已用模拟响应验证。
- [x] Worker：先记录预留意图，通过 Cloudflare 预留空 Worker 并持久化不可变 ID，再上传。上传后 manifest 尚未写入时，只在 Worker ID 和既有存储归属均可核验时续跑，保持原有密钥；CLI 与 Dashboard 按不可变 ID 删除，不接受旧无归属入口。已通过模拟远端请求的真实 CLI 进程验证，未部署到真实 Cloudflare。
- [x] Turnstile：按账号、Worker 不可变 ID、site key 和创建时间确认归属；创建前写意图，返回后持久化公开身份，不记录 secret。禁用按名称和旧版本前缀认领或清理；保留 D1 租约与 old∪new 域名过渡，CLI 和 Dashboard 删除前核验精确 site key。
- [x] `DeployPort`：CLI 通过仅 Node 可用的 Cloudflare 适配器开通、核验和销毁托管资源并发布 Worker。覆盖 D1、KV、Worker、R2、Vectorize 和 Turnstile、D1 发布租约、域名核验及归属清单写入；CLI 保留意图日志、所有权判断和销毁顺序。实际 CLI 进程在模拟 Cloudflare 上验证了发布后失败续跑、缺失归属记录拒绝续跑、同名 Worker 身份替换拒绝销毁及完整删除顺序；候选 Git 包验证管理入口不暴露给 Worker 或浏览器。未操作真实 Cloudflare。
- [x] 正式 Docker 镜像只初始化空持久卷；拒绝临时卷、有数据但无标记的卷、归属冲突和 `--replace` 切卷。实际删除并重建容器后，在原卷上验证同一管理员登录、D1 记录、R2 文件和 DO alarm；也验证 CLI `--replace` 正常保留原卷及管理员。运行 `pnpm --dir packages/cli run test:docker-smoke`。
- [x] 单个 1.0.0 候选 Git 包包含内部 workspace，并通过 `flarebase/platforms/cloudflare` 提供 preset。用 npm 12 从仓库外执行 `npm install` 和 `npm ci`：纯 SDK 不自动安装 Wrangler 或 React 系列宿主；显式安装 Wrangler 后，CLI `deploy --dry-run` 生成预览且不写 schema lock，本地 Worker 可访问管理端并通过正式 API 读写主 D1。仅验证本地 Git 候选，未发布标签。
- 退出：CLI build/test；deploy dry-run；docker smoke（无备份）通过。

### Phase 5：管理端
- [x] 表侧栏、记录/导入、Rules 和 Settings 已接入扁平 API；去掉创建 DB 和实例选择，保留表入口。ERD、schema store 和开发态 Schema 编辑器使用 `database.tables`；插件表只读；Schema sidecar 仅监听回环并核验活跃管理员会话，不再提供 PG/Neon 数据库入口。
- [x] 本地生产构建和类型检查通过；80 个单元测试、5 个 Playwright 界面用例、3 个连接本地 Worker 的浏览器用例通过。Schema Editor 首次实测发现保存后 Worker 冷重启可能超过 5 秒；先复现失败，再用有界的等待覆盖真实重启和表记录读取。
- 退出：dashboard build/check/unit/e2e/live 通过。

### Phase 6：文档 / CI / 全量验证
- [x] §7.7 文档矩阵、旧版规格归档、CHANGELOG 和 1.0 文档已同步。六项文档检查和生产构建通过，关键配置与 Admin SDK 示例通过候选包类型检查。CI 工作流保留本地集成、SDK、Dashboard 和候选包验证。
- [x] `StoragePort`：文件 HTTP、Dashboard、函数存储代理、签名授权和过期清理均经 Cloudflare R2 adapter；领域层不直接使用 R2 对象或 binding。适配器契约覆盖流、Range、元数据、分页、原子条件写及 multipart。本地 Worker 复现空内容让 multipart 授权的 ETag 不变；各状态变更现写入独立 nonce，并验证两次读取同一快照时只能按剩余配额放行。Docker 同卷文件读回和仓库外 Git 包上传/下载也已验证。
- [x] `AssetsPort`、`RateLimitPort`、`CaptchaPort` 和 `VectorPort`：正式静态资源路由、API/认证限流、Turnstile 校验、Vectorize HTTP 和可信函数共用 Cloudflare 适配器。保持静态资源路由与安全策略、限流主体与两层顺序、验证码 action/hostname 校验及向量 JSON 契约；向量查询声明按 ID 查询能力。已验证本地 Worker、模拟 provider 契约和候选 Git 包；未调用真实 Vectorize 或 Turnstile。
- [x] `AnalyticsPort`：请求日志、Dashboard 指标和历史、事件写入与查询通过 Cloudflare preset。指标查询优先 Analytics Engine，认证或查询失败回退 LogsDO；自定义事件始终走 LogsDO，未新增 SQL 入口。Cloudflare 协议用模拟响应验证，正式 analytics 和 admin 路由通过本地 Worker 回归。
- [x] `EmailPort`：认证邮件与可信函数共用发送契约；Cloudflare preset 使用独立的邮件 adapter，保留 Resend 幂等键、原有服务商和 Workers 邮件绑定。失败日志不包含服务商回显的邮件内容。adapter 契约与仓库外候选 Git 包已验证；未向真实服务商发送邮件。
- [x] `PushPort`：推送路由、管理端试发、登出清理和表 hooks 共用 FCM adapter；设备登记仍在主 D1。模拟 FCM 覆盖单设备无效、主题失败不清理设备、暂时故障重试，保留现有授权和路由契约。仓库外候选 Git 包与全量本地 Worker 已通过；未访问真实 FCM。
- [x] 将 Data Isolation、Database Internals 和业务表 Access Rules 文档对齐主 D1：用行级规则解释逻辑隔离，移除旧 DO 数据库分块、PostgreSQL 和 500 条分批说明，示例通过当前配置类型检查。
- [x] `RuntimePort`：Workers preset 提供可信客户端 IP、网关鉴权后的转发 origin、HTTPS 判定、区域、时间、UUID 和后台任务能力。缺失/错误网关证明不回退到代理配置；本地/自托管不采纳请求的 `CF-Ray` 区域。Hono 请求和领域后台任务只消费端口，Worker 入口保留 `ExecutionContext`；适配器、认证 Cookie、限流、Service Key、本地持久性和全量 Worker 回归均已验证。
- [x] `SchedulerPort`：CLI 通过 preset 生成规范、去重的 Cloudflare Cron 注册；Worker 按收到的表达式身份分发，不按分钟跨表达式触发。Cloudflare 和自托管共用主 D1 投递账本，领域调度不含 D1 SQL；OAuth 与日志 DO 的原生定时经 alarm 端口，Rooms 继续通过 ActorPort。实际本地 Worker 验证重复投递只提交一次、真实 DO alarm 清理并续设；CLI、发版候选和便携包烟测通过，未触碰真实 Cloudflare。
- [x] 认证端口的 OAuth 状态子契约：sign-in/link 的临时状态、续租和完成票据通过 `OAuthStatePort` 走既有 AuthDO。移除旧 KV 回退及旧认领路由；新状态仍单次消费，同一票据的并发完成、丢响应后重试和浏览器绑定由本地 Worker 回归验证。
- [x] 认证持久化的 D1 原生连接、会话条件轮换和原子会话限额移入 SQL adapter，经 Cloudflare preset 组装；不公开认证 SQL 入口。统一认证和入门文档中的主库及 OAuth 权威来源说明。
- [x] `AuthPort`：认证路由和管理操作通过类型化用户、会话、身份、令牌、MFA、Passkey、管理员及设备记录操作访问主 D1，并通过 `OAuthStatePort` 访问 AuthDO。应用继续负责授权，SQL adapter 保留原有身份占用、条件写和原子事务约束。已通过全量 Worker 集成、本地 CLI 的登录并发及重启恢复验证，以及仓库外候选 Git 包验证；未部署至真实 Cloudflare。
- [x] `KvPort` 覆盖正式 KV 路由、可信函数和内部日志、缓存及分片上传状态，保留 Service Key scope、TTL 和不透明分页游标；HTTP 不暴露框架内部 KV（包括显式别名）。可信函数通过类型化认证记录端口访问主库，保留无本地绑定时的既有 HTTP fallback。
- [x] OAuth 协调器通过 actor 状态、alarm 和运行时钟端口访问短期状态，Cloudflare 原生类型留在 Worker 入口与适配器；移除没有生产调用的旧 D1 SQL 工具。管理端的 Live 监控探针通过 ActorPort 发出请求。
- [x] 将管理端销毁编排与 Cloudflare 管理 API 分离，使用 Worker 可用的类型化适配器。管理端与适配器契约验证先核验不可变归属、跳过外部资源、R2 失败时停止后续删除；未操作真实云资源。
- [x] 77 个本地 Worker 集成套件、2,502 个用例八分片首轮通过；JS SDK 85 项、React Native SDK 88 项端到端通过；重新生成 SDK/HTTP smoke 与工作区产物逐字节一致。
- [x] 最终工作区构建和单测通过，其中服务端单测 2,285 个；Linux 便携包实跑通过（macOS 专用用例未在 Linux 运行）。真实 Docker 同卷重建读回管理员、D1、R2 和 DO alarm。独立目录用最终 Git 候选验证安装、锁文件重装和 deploy dry-run；候选标签对象对应提交 `9b2d45de2de6bbbdf044708afd9d634599f413de`，没有发布。
- [x] §9.1 两阶段探针仅访问回环地址，以两个 CLI/Miniflare Worker 进程和同一持久目录验收；校验新运行版本、原账户、D1 记录和文件内容。托管资源身份与变更另由模拟 Cloudflare 管理 API 的用例覆盖。
- [x] CI 的候选 Git 包烟测也使用相同探针：从仓库外实际安装候选包，以 `release: true` 在本地启动，确认公开初始化关闭，经 CLI 创建首位管理员；在同一数据目录启动第二个 Worker 版本后，重新登录读回同一 D1 行与 R2 文件。未执行云端部署。
- [x] 手动发布核对本次 release-smoke 实测候选包的 SHA256 和 Git tree；缺失的 Git tree、错误的 SHA256 或不匹配的 Git tree 都不推送标签。用隔离 Git 远端跑过这些拒绝分支及匹配成功分支；未向 GitHub 推送。
- [x] 本地 Miniflare 主 D1 混合负载基线（30 轮并行写入、单条读取、列表+精确计数、FTS 搜索，各 30 次）：p50/p95 分别为 15/31、30/41、38/49、38/50 ms。校验真实 HTTP 响应、持久记录总数和 D1 参数绑定；这是本地基线，不代表线上延迟或生产验收。
- [x] 补齐 §9 的登录并发及批处理负载：`node scripts/smoke-primary-dev.mjs --load` 在真实本地 CLI Worker 上并行发送登录、读取、单条写入和混合批处理，各 30 次。单次实测共 120 个正常请求、24.4 请求/秒，登录 p50/p95 为 112.7/136.5 ms，最终核验主库 121 条记录。受控限流突发 160 次得到 43 个成功和 117 个带 `Retry-After` 的 `429`；只验证限流行为，不代表 Cloudflare 容量。命令接入 release-smoke，按功能回归失败，不设延迟或吞吐阈值。
- 退出：§9 必须通过的检查全绿；负载基线已记录。灾难恢复演练、未来平台和量化性能阈值均不阻塞 1.0。

### Phase 7+：多平台 adapter
- Node：SQLite / FS / SQLite KV / 内存限流 / 单进程 Actor / node-cron。
- CloudBase：PG / COS / PG KV / PG NOTIFY / 7-field timer / 云函数 WebSocket。
- 每个端口先过 conformance，再接 preset；Actor/Live/Rooms 按 capability 降级。
- Docker 切换 Node runtime。

## 9. 验证矩阵

| 层 | 验证 |
|---|---|
| ports | §3.2 每个端口有 Cloudflare adapter；conformance 与 capability 一致性通过 |
| server | unit + integration；唯一 `DB`；CRUD/schema/关系展开/Live 不暴露内部表（覆盖管理员和 Service Key）；拒绝旧选择参数和旧密钥约束 |
| 关联搜索 | 服务端函数和插件可对已配置的业务表执行关联搜索；内部表不可访问，且不生成公开 HTTP/OpenAPI/SDK 入口 |
| 批处理与 Live | 混合写入失败整批回滚；按过滤条件写入时跳过无权行且不披露，并分别验证获准记录恰好到上限可提交、超过上限时返回 `400` 且不写入；只在成功提交后通知，重连后重查而不重放 |
| SDK | unit + e2e；generated diff；README/llms 示例 |
| CLI | unit；deploy dry-run；CLI 首次创建 D1，创建后部署失败可凭归属记录续跑且不重复创建；缺失或不匹配时停止，不接管预建空库或同名库；全新资源/卷隔离，拒绝 0.5 资源/卷；`destroy` 不碰旧资源；Docker smoke（无备份） |
| Phase 1 链路 | 正式 Worker 入口，唯一数据库绑定为 `DB`；HTTP 验证管理员初始化及登录、普通用户登录及单条写入；用同一目录启动新进程后，管理员无需重新初始化即可登录，普通用户登录并经单条读取 API 读回记录 |
| 持久性 | Miniflare 用同一持久目录启动更新后的 Worker 进程、Docker 用自己的 1.0 卷重建容器后，均能登录、读取已写入的记录和文件；不部署真实 Cloudflare，也不是灾难恢复演练 |
| 单 D1 混合负载 | 并行覆盖登录、业务读写和批处理；记录场景、登录延迟、吞吐和过载错误。正常负载下的功能回归阻塞发布；不设 QPS 或延迟硬门槛 |
| dashboard | unit + e2e + live；schema/settings/overview/monitoring/ERD |
| docs/CI | verify + build；链接检查；OpenAPI snapshot；release smoke |

### 9.1 Miniflare 持久性验收

CI 用 `node scripts/smoke-git-release.mjs <git+file://…#v1.0.0>` 从工作区外安装候选包并重装锁文件，运行部署 dry-run 后以 `release: true` 启动本地 Worker。脚本先通过 CLI 初始化管理员，再用普通用户写入 D1 记录和二进制文件。它随后停止进程，更新验收函数的运行版本，使用同一 1.0 持久目录启动新的 Miniflare Worker，重新登录并核对管理员、用户 ID、D1 的记录与所有者，以及文件 SHA256。两阶段探针 `scripts/smoke-miniflare-persistence.mjs` 只允许回环地址、不跟随重定向；不会部署或删除云资源。

Cloudflare 管理 API 的创建、续跑、归属和销毁通过模拟响应验收；Docker 同卷重建仍单独执行。无需真实 Cloudflare 账号、域名或 Token。手动 GitHub Actions 可只构建候选（`publish=false`）；显式选择发布时，同一工作流的 CI 必须全绿，且待推送 bundle 的内容须匹配本次测试的制品。

## 10. 风险与默认项

### 风险

- 单 D1 集中：容量、吞吐和故障域共用，认证/控制/业务争用同一数据库；用 §9 混合负载记录基线。
- 内部表隔离由业务表清单和分离的专用访问路径保证；前缀校验只防命名冲突，不能替代访问控制。
- CloudBase WebSocket 实例隔离：Live/Rooms 依赖 PubSubPort，能力可能降级。
- Docker 切换 Node：Actor/Live/Rooms/Scheduler 需 Node adapter，迁移期保留 workerd。
- 单包交付 + optional peer：需确保未导入的 adapter 不拉入平台 SDK。
- 1.0.0 破坏性变更：无旧数据迁移，文档必须明确。

### 默认项

- 保留 schema migration（`migration` 命令、`TableConfig.migrations`）；删 `migrate`。
- 保留 `seed` 与 import；删 backup/export。
- `admin.table()` 走 `/api/db/tables/*`；管理端页面走 `/admin/api`。
- 插件 schedule identity 保留 `plugin-function:<plugin>/<function>`。
- 旧 `?instance`/`?dbKey` 返回 `400`；不再读取管理端旧的实例偏好。
- `why-flarebase/data-isolation` 改写为逻辑隔离/access rules。
- 保留 CF/Docker/pack；Node/CloudBase 后续。
- 不 commit/push，除非按 Phase 提交策略执行。

## 11. 进度清单

- [x] Phase -1：CF 依赖盘点
- [x] Phase -1：端口草案与包结构
- [x] Phase -1：Node/CloudBase 能力矩阵
- [x] Phase -1：决策确认（30 项）
- [x] Phase 0：记录评审决定，冻结首条链路的接口、表及资源归属和验收矩阵
- [x] Phase 1：单 D1 端到端链路
- [x] Phase 2：server API 收敛 + 功能删除；服务端单测、全量 Worker 集成及运行态 OpenAPI 快照一致性通过。
- [x] Phase 3：SDK / 生成物；工作区构建/单测、两套 SDK 端到端和生成物逐字节核对通过。
- [x] Phase 4：CLI / 部署；模拟管理 API、部署 dry-run 与 Docker 同卷重建通过。
- [x] Phase 5：管理端
- [x] Phase 6：文档 / CI / 全量验证；Miniflare 及模拟管理 API、Docker 同卷重建、候选包安装/重装、文档和本地发布门禁验证通过。
- 后续范围（不属于 1.0）：Phase 7+ Node / CloudBase adapter。

## 12. 变更记录

- 2026-11-27：Phase -1 分析完成；记录 30 项决策、CF 依赖清单、端口草案、Node/CloudBase 能力矩阵与阶段计划。
- 2026-11-30：写入 11 项评审决策；提前 Wrangler 和 CLI scaffold，明确端口交付、数据持久性及性能验证门槛。
- 2026-11-30：确认 `searchRelated` 仅在受信任的服务端函数/插件中保留，随单 D1 改造迁移。
- 2026-11-30：确认首次部署的 D1 由 CLI 创建并登记，禁止接管预建空库及按名称认领现有库。
- 2026-11-30：确认 `batch-by-filter` 的获准记录超出单批上限时整批拒绝，不截断、不续批。
- 2026-11-30：确认 Phase 1 提前实现正式表 API 的单条写入和读取，并通过正式 Worker 入口验证跨进程持久性。
- 2026-11-30：确认首次 Cloudflare 部署失败后，可凭已持久化且可核验的 D1 归属记录自动续跑。
- 2026-11-30：确认 Phase 1 通过 HTTP 验收管理员和普通用户两套认证，不要求提前改造管理端 UI。
- 2026-11-30：补齐内部表及初始化归属、托管资源识别和 Git 包验收，冻结 Phase 1 开工契约。
- 2026-12-01：完成 Phase 1 的运行时配置抽离；单 D1 绑定切换、正式表路由和跨进程持久化验收尚未实施。
- 2026-12-01：分离认证与业务元数据，通过同一 D1 上的 schema 共存与认证事务护栏测试；运行时绑定尚未切换。
- 2026-12-01：认证运行时切到 `DB`。部署不按名称认领新主库，删除不根据名称或旧 `AUTH_DB` 记录发起；首次部署失败续跑仍待 Phase 4。
- 2026-12-01：接通正式单条读写；Worker 验证普通用户登录、按业务表配置授权、同库写入和读取。尚未验证跨进程重启。
- 2026-12-01：用真实 CLI 启动两个连续的单 D1 Worker 进程，验证管理员、普通用户和记录跨进程持久化；另验证未标记开发目录被拒绝且内容未改动。
- 2026-12-01：正式单条读写切到 DatabasePort、D1 adapter 与 Cloudflare preset；再次通过跨进程 smoke，验证发布 staging 和 npm 制品包含三个内部 workspace。
- 2026-12-01：单库列表和计数通过 Worker/D1 集成验证；确认 `count` 和 `search` 为保留记录 ID。
- 2026-12-01：正式搜索、更新和删除通过 Worker/D1 验证；单条写入在提交时防止使用陈旧的授权快照。
- 2026-12-01：正式混合批处理与按筛选批处理接入单 D1；公开操作数量和字节上限同步到 OpenAPI 和 SDK 文档。
- 2026-12-01：单库表 Live 接通 Cloudflare PubSub adapter，真实 WebSocket 验证已提交写入通知、回滚静默和自定义频道隔离。正式表请求的分析标签不再写 namespace。
- 2026-12-01：应用和插件 DB 触发器、单库 `admin.table()` 与服务端专用 `searchRelated` 接到正式表处理器；Worker/D1 集成验证了提交前后快照及回滚不触发。
- 2026-12-01：认证持久化只使用主 D1；本地及部署配置拒绝旧认证 provider/connectionString，CLI 不再为认证开通 Hyperdrive 或自动迁移 provider。
- 2026-12-02：本地 Schema 编辑器改为直接保存 `database.tables` 并使用主 D1 执行签名重命名；真实 CLI 冷重启验收确认记录、全文搜索和认证仍可用。
- 2026-12-02：主 D1 的云部署与删除切到严格归属验证；移除旧多 D1 / Hyperdrive 资源创建代码，不允许通过参数覆盖已登记的账号或 Worker。
- 2026-12-02：补齐托管 KV 的严格归属和显式外部 KV 只绑定规则，CLI 与 Dashboard 删除前均核验 D1 / KV；未执行真实 Cloudflare 操作。
- 2026-12-02：Vectorize 部署与销毁接入创建代次核验，显式外部索引只绑定；保留失败部署的待完成记录。
- 2026-12-02：R2 绑定及销毁改用创建代次核验；清空仅走已核验桶的 Cloudflare API，不经过 Worker URL。
- 2026-12-02：预留 Worker 并登记不可变 ID；模拟发布后网络错误，重试复用 Worker、存储和密钥并完成 manifest。同名替换和缺失 D1 归属均拒绝。
- 2026-12-03：托管 Turnstile 已加入严格归属与失败续跑，手工 CAPTCHA 凭据仍为外部资源；仅模拟远端验证。
- 2026-12-03：正式 Docker 实施卷格式与归属标记；实际容器重建验证管理员、D1、R2 与 DO 数据；错误部署 ID 不会导致 `--replace` 停止或删除原容器。
- 2026-12-03：修正 npm 从 Git checkout 重打包时丢失内部 workspace 的问题；本地 `v1.0.0` 候选包已通过仓库外安装及运行验收。CI 去掉 PostgreSQL 服务，并加上生成物差异及实际 Docker 重建检查。
- 2026-12-03：正式文件链路接入 Cloudflare `StoragePort`；本地 Worker 验证并发 multipart 字节预算，候选 Git 包携带 R2 adapter。
- 2026-12-03：静态资源、限流、验证码和向量端口接入正式路径；迁移 Dashboard/限流集成夹具到单 D1。三级全量集成复跑仍有 10 个失败套件，不能以定向绿灯代替全量验收。
- 2026-12-03：旧表集成用例迁入单 D1 接口，保留原子回滚、逐行 Rules、字段验证和鉴权覆盖。新增真实 D1 迁移失败后的数据、DDL、版本与重试验证；Live 用独立业务表，避免测试专用唯一约束污染共享夹具。管理端本地构建、类型、单元和两组浏览器验收通过。
- 2026-12-03：批量 upsert 拒绝附带的 `updates` / `deletes`（包括空数组）。首次复跑暴露的 Live 表约束和 schema 探针串扰均已隔离；最终版本 8 个服务端 shard 首轮全部通过（77 个套件、2,499 个用例），服务端单测 2,387 个通过。此轮结果是历史记录；最终本地验收见 §9。
- 2026-12-03：移除本地运行的旧数据库绑定分支。复用 Wrangler 实际解析结果拦截带引号、嵌套或远程预览的旧数据库绑定；验证 Linux 便携产物、真实 dev/seed、Docker 同卷重建。共享旧配置类型、schema lock / reset 及 typegen 的旧分支还待删除。
- 2026-12-03：共享表配置、typegen 和 schema lock 已改为扁平单库；移除旧 provider、regex config fallback 及 Hyperdrive 生成。用真实 CLI 验证旧/损坏锁及输入状态不被改写；本地 D1 重置入口待确认。
- 2026-12-03：按确认结论实施云部署拒绝和显式本地 D1 重置。真实 CLI dry-run 验证拒绝后不打包、不改锁；本地 Worker 验证运行中的状态槽不可重置、重置后不载入旧数据、恢复副本可重新登录并读回原记录。

- 2026-12-03：确认 1.0 验收不部署真实 Cloudflare。回环专用持久性探针、CLI 模拟云端创建续跑/销毁、候选包发布模式复验、主 D1 混合负载 120 次正常请求和 Docker 同卷复验均通过。最终本地候选标签对象为 `22c2a2eaedc7a269145c8a76981b6b154e0a5c84`，未发布。
