# FlareBase Lean Core / 多平台适配计划

> 状态：Phase 0 首条链路的设计契约已冻结；后续阶段的实现验证见 §8。未开始代码实施。
> 基线：`master` @ `f39458f`（v1，0.5.0）。
> 目标版本：`1.0.0`（breaking change）。
> 实施分支：`lean-core`，按 Phase 提交，不 push，除非明确要求。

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
| 11 | 删除自研备份与导出；发布验证正常重部署和容器重建后的持久性，不要求灾难恢复演练 |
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
| 30 | 执行：新建 `lean-core` 分支，按 Phase 提交，不 push |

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
- 1.0 的 `SERVICE_KEY` 与配置中的 Service Key 重新签发，开发和生产各用各的，不复制旧密钥。`serviceKeys.keys[].constraints` 中出现旧 `env` 或 `tenant` 时，在配置校验或启动时拒绝，不得静默剥除；保留 `expiresAt`、`ipCidr`、`release` 和现有开发/发布环境文件。
- 不要求灾难恢复演练通过才发布。文档明确不再提供框架级备份/导出，灾难恢复由部署方负责；正常重部署/容器重建的持久性仍是发布门槛。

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
- `docId` 禁止包含 `:`；表名不得以 `$` 开头。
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
- 新表 API 和管理端数据库 API 收到 `?instance` 或 `?dbKey` 返回 `400`，指出参数已移除；不把请求改写成单库操作。旧路由不提供兼容转发。
- `batch` 在同一表内原子提交插入、更新和删除；任一写入失败时全部回滚。超过单批可提交上限时，在写入前拒绝，不静默拆批。
- `batch-by-filter` 只处理按行授权通过的记录，不返回被跳过记录的 ID 或数量；全部跳过时与没有匹配记录的结果一致。获准记录超过单批上限时返回 `400` 并提示缩小过滤范围，不修改任何记录，不截断或返回续处理标记。在上限内，获准写入原子提交；任一写入失败则整批回滚。并发变化使预读授权不再成立时，不得继续使用过期的授权结果提交。
- 保留 `searchRelated` 作为受信任的服务端函数/插件内部能力，接入单 D1；不新增公开 HTTP 路由、OpenAPI operation 或公开 SDK 方法。参与查询的表及关系均须通过业务表清单和现有服务端授权边界。

### 3.5 单 D1 内部表与初始化

| 所属 | D1 内部表 | 初始化及处置 |
|---|---|---|
| 认证与管理认证 | `_auth_meta`、`_users`、`_sessions`、`_users_public`、`_admins`、`_admin_sessions`、`_email_index`、`_oauth_index`、`_anon_index`、`_phone_index`、`_passkey_index`、`_oauth_accounts`、`_email_tokens`、`_mfa_factors`、`_mfa_recovery_codes`、`_webauthn_credentials`、`_webauthn_challenges`、`_auth_challenges`、`_push_devices` | 认证 schema 负责；首次认证操作前确保初始化，即使没有业务表。旧认证 `_meta` 改名为 `_auth_meta`，不迁旧数据。 |
| 业务 schema 与搜索 | `_meta`、由业务表生成的 FTS 辅助对象 | 业务 schema 初始化负责。FTS 对象不是业务表：生成前检查命名冲突，不进入通用接口的业务表清单。 |
| 业务响应分页 | `_flarebase_response_cursors` | 保留，由 D1 分页存储按需创建。 |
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
| KV（internal + user-defined） | OAuth fallback、websocket pending、`routes/kv` | Runtime/KvPort | 低 |
| Vectorize | `routes/vectorize`、admin SDK | VectorPort | 中（CF only） |
| Analytics Engine | `lib/analytics-*`、admin analytics | AnalyticsPort | 中 |
| Rate Limiting binding | middleware、auth | RateLimitPort | 低 |
| Turnstile | captcha middleware、CLI provisioning | CaptchaPort | 低 |
| Workers ASSETS | admin/frontend assets | AssetsPort | 低 |
| `send_email` binding / Cloudflare Email | `lib/email-provider` | EmailPort | 低 |
| CF API / wrangler / Miniflare | `cli/deploy`、`destroy`、`runtime-scaffold`、Docker | DeployPort | 中 |
| AuthDO（OAuth state） | `routes/oauth`、`oauth-state-store` | AuthPort / ActorPort | 中 |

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
- Push `getSharedMirrorDb('shared')` 改唯一 `DB`。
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

- 页面处置矩阵：database/create-database、migrations、client/admin SDK、server/config-reference、raw-sql、service-keys、native-d1-*、architecture/database-internals、admin-dashboard/schema-editor+navigation-map、room/*、plugins/*、functions/context-api、api/*、getting-started/configuration、guides/backup-restore、why-flarebase/data-isolation 标注 keep/rewrite/delete。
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
- Phase 2 前用 D1 边界测试确定批请求的具体上限，并同步到 OpenAPI 和 SDK 文档；超限整批拒绝的语义见 §3.4。
- 退出：首条链路的设计可直接实施。批处理实测上限、远端资源核验和发布制品验收仍归后续阶段，不影响本地开工。

### Phase 1：单 D1 端到端链路
- [ ] 抽出 `runtime-config`，保持 Worker 启动、CLI 生成的函数注册器、发布模式校验、开发模式配置覆盖与重载行为不变。
- [ ] 搭建最小 `packages/ports` 和 D1 adapter；按 §3.5 在唯一 `DB` 初始化认证和首条链路所需的业务 schema，不把控制库旧元数据搬入新库。首条链路经过的中间件不得依赖旧数据库绑定；与首条链路无关的旧路径在 Phase 2 清理。
- [ ] 在正式 Worker 入口实现 `POST /api/db/tables/{table}`（`dbInsertRecord`）和 `GET /api/db/tables/{table}/{id}`（`dbGetRecord`）；这两条路由只用唯一 `DB`，不转发到旧 namespace 路由，不走测试专用入口。
- [ ] 同步最小 Wrangler 开发/测试绑定及 CLI runtime scaffold，不等 Phase 4。用 1.0 独立资源和持久化目录，通过 HTTP 完成管理员初始化和登录，再以普通业务用户登录，通过正式表 API 写入记录。此阶段不要求改造或验收管理端 UI。
- [ ] 停掉进程，用同一 1.0 持久化目录启动新进程。管理员无需重新初始化即可登录，普通用户重新登录后通过正式表 API 查回记录；验证旧资源/卷拒绝路径不会写入旧状态。
- 退出：shared/server 编译；首条链路测试通过。只完成构建或 dry-run 不算链路跑通。

### Phase 2：server API 收敛 + 功能删除
- 在 Phase 1 的两条正式表路由基础上补齐其余 7 个 operation；schema/live/room/push/plugins/functions/rules 单库化。
- 将函数/插件上下文的 `searchRelated` 接到单 D1，移除对旧 namespace HTTP 路径的依赖。
- 删除剩余 `DatabaseDO` / 旧 PG / `pg` 路径；同步受影响的集成绑定和测试，不留指向已删除类的配置。
- 删 SQL/事务/备份/导出/D1 代理/plugin migration；管理端 API 扁平化。
- 退出：server unit + targeted integration；OpenAPI 可生成。

### Phase 3：SDK / 生成物
- core/admin/web/RN/SSR；live parser；生成物/快照/smoke。
- 退出：SDK build/test；generated diff 为空；sdk-e2e 通过。

### Phase 4：CLI / 部署
- 在 Phase 1 已可运行的 scaffold 上完成单 D1 生命周期、命令删除与依赖拆解、发布模板、环境和 lockfile。
- 在首次真实 Cloudflare 部署前实现并验证 §2.4 的 D1 待完成归属记录、失败续跑和拒绝认领，以及其他框架托管资源的归属核验；本地 Phase 1 smoke 不依赖远端资源。
- 更新单包打包清单与 preset 入口；由仓库外业务项目安装候选 Git 包，验证新 workspace 模块随包交付且可启动。
- 退出：CLI build/test；deploy dry-run；docker smoke（无备份）通过。

### Phase 5：管理端
- 17 项界面/API/测试改造；e2e/live。
- 退出：dashboard build/check/unit/e2e/live 通过。

### Phase 6：文档 / CI / 全量验证
- 文档矩阵、verify 脚本、CI、specs、CHANGELOG。
- 核对 §3.2 全部端口均有 Cloudflare adapter 实现和 conformance 覆盖；补齐 Cloudflare 重部署和 Docker 同卷重建的持久性验收，记录单 D1 混合负载基线。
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
| 持久性 | 独立 Cloudflare 验收实例重新部署、Docker 用自己的 1.0 卷重建容器后，均能登录、读取已写入的记录和文件；不是灾难恢复演练 |
| 单 D1 混合负载 | 并行覆盖登录、业务读写和批处理；记录场景、登录延迟、吞吐和过载错误。正常负载下的功能回归阻塞发布；不设 QPS 或延迟硬门槛 |
| dashboard | unit + e2e + live；schema/settings/overview/monitoring/ERD |
| docs/CI | verify + build；链接检查；OpenAPI snapshot；release smoke |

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
- [ ] Phase 1：单 D1 端到端链路
- [ ] Phase 2：server API 收敛 + 功能删除
- [ ] Phase 3：SDK / 生成物
- [ ] Phase 4：CLI / 部署
- [ ] Phase 5：管理端
- [ ] Phase 6：文档 / CI / 全量验证
- [ ] Phase 7+：Node / CloudBase adapter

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
