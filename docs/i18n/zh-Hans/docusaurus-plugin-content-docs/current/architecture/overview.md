---
sidebar_position: 0
sidebar_label: 概览
slug: /architecture
---

# 架构概览

FlareBase 如何处理每个请求：从 HTTP 入口到对应的存储后端。

## 总体架构

```
Client SDK ──HTTP/WS──▶ Worker (Hono)
                            ├─▶ D1 (DB): business, auth, and operational data
                            ├─▶ Durable Objects: realtime, rooms, OAuth, and logs
                            ├─▶ R2: file storage
                            └─▶ KV: ephemeral state and caches
```

一个 Worker 把请求路由到对应服务。应用表默认使用主 D1 绑定，也可以选择 SQLite Durable Object 存储。Worker 只暴露应用及其插件声明的业务表；内部存储由对应服务持有。

## Cloudflare 运行时

Worker 直接使用 Cloudflare 绑定。D1 和 SQLite Durable Objects 共用表 API；表通过 `storage: "do"` 选择 Durable Object 存储。CLI 构建 Worker，并通过 Wrangler 管理 Cloudflare 资源。

## 请求生命周期

### 中间件链

每个 HTTP 请求在到达后端之前都经过固定的中间件链：

```
Request
  │
  ▼
Error Handler ─── Global error boundary, catches all exceptions
  │
  ▼
Logger ─────────── Request/response logging
  │
  ▼
CORS ───────────── Cross-origin resource sharing
  │
  ▼
Rate Limit ─────── 2-tier: software counter + Cloudflare Binding ceiling
  │
  ▼
Auth ───────────── JWT verification and session authority checks [/api/*]
  │
  ▼
Internal Guard ─── Restricts internal endpoints [/internal/*]
  │
  ▼
Route Handler ──── Routes to the feature's configured service
                   (table handlers authorize operations and rows)
```

认证在表处理器评估访问规则之前提供主体。表处理器检查请求的表和范围，再对普通客户端应用行规则。`release: true` 时，缺少规则的客户端操作会被拒绝。

### 请求到主表

例如 `GET /api/db/tables/notes` 会用 `database.tables` 解析 `notes`，应用调用方的授权，并使用主 D1 数据库。查询过滤不能代替读取规则。成功的写入在提交后可以发布 Live 通知；回滚的写入不能。

## Durable Object 类型

### Auth（以 D1 为主，用 DO 协调 OAuth）

用户、会话、OAuth 身份、MFA 和通行密钥存放在主 D1。`AUTH` Durable Object 只处理短时的登录和账户关联状态，并用围栏声明完成票据。状态被原子消费，KV 不能作为回退。普通密码登录和表请求不使用这个 OAuth 协调器。

### DatabaseLiveDO

通过 Cloudflare **Hibernation API** 管理实时数据库订阅流和服务端广播：

| 职责 | 说明 |
| ------------------ | -------------------------------------------------------- |
| 订阅 | 带服务端过滤的集合变更通知 |
| 服务端广播 | 通过 `/api/db/broadcast` 的 HTTP 广播 |
| 休眠 | 空闲连接可以休眠，唤醒后重新登记过滤条件 |

### RoomsDO

面向多人游戏、协作编辑和实时仪表盘的、由服务端裁决的实时状态通道：

| 职责 | 说明 |
| -------------- | -------------------------------------------------------- |
| 房间状态 | 共享、玩家和服务端三块状态 |
| 成员 | 按房间跟踪用户在线/离线（替代 presence） |
| 信号 | 已连接客户端之间的任意消息 |
| 休眠 | 空闲房间可以休眠；房间状态使用 DO Storage |

## 辅助存储

| 服务 | 角色 | 例子 |
| ------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **D1** | 主数据库（DB） | 认证数据、主业务表、计划投递和部署租约 |
| **DO** | 原子 OAuth 协调器 | 按键分片的五分钟登录/关联状态，以及一分钟的浏览器续接 |
| **KV** | 临时状态缓存 | 短时 WebSocket 等待门、分片上传跟踪、邮件缓存、推送投递日志 |
| **R2** | 文件存储 | 用户上传、签名 URL、分片上传 |

FlareBase 里的 KV 大多是临时或缓存用途。把持久业务记录放在主 D1，把 actor 状态放在 actor 自己的存储里。

## 部署与开发方式

FlareBase 使用同一种 Workers 运行时模型。宿主决定绑定、入站和持久化如何提供。

| 方式 | 命令 |
| --- | --- |
| Cloudflare Workers | `npm run flarebase -- deploy --env-file .env.worker` |
| 本地开发 | `npm run flarebase -- dev --env-file .env.local` |
| 自托管（实验性） | [独立的官方 workerd 镜像](/docs/getting-started/workerd-self-host) |

## 下一步

- [**数据隔离与多租户**](/docs/why-flarebase/data-isolation) — 行级访问规则如何在主数据库中隔离数据
- [**安全模型**](/docs/architecture/security-model) — 三阶段成员校验和攻击防护
- [**成本分析**](/docs/why-flarebase/cost-analysis) — 要测量哪些请求和资源
- [**认证架构**](/docs/architecture/auth-architecture) — 以 D1 为主的认证架构和令牌生命周期
- [**数据库内部结构**](/docs/architecture/database-internals) — 惰性 Schema 初始化、迁移、事务和 UUID v7
- [**数据库订阅与 Room 内部结构**](/docs/architecture/database-live-internals) — WebSocket 休眠、RESYNC，以及服务端裁决的房间
- [**部署架构**](/docs/architecture/deployment) — Workers 部署和配置注入
- [**限流**](/docs/architecture/rate-limiting) — 两层防护、认证专用保护和 WebSocket DDoS 门
