---
sidebar_position: 100
sidebar_label: 常见问题
---

# 常见问题

## 一次 FlareBase 部署的成本由什么决定？

FlareBase 不按用户收取许可费。Cloudflare 仍对基础设施计费。把 D1 操作和存储、Worker 请求、实时流量和文件存储分开估算。参见 [成本分析](/docs/why-flarebase/cost-analysis) 里的示例，不要把它们当成你的应用报价。

## 为什么 FlareBase 快？

Worker 在靠近调用方的位置运行应用逻辑，并用 D1 存放业务和身份记录。端到端延迟仍取决于数据库位置、查询形态、索引和授权。在目标部署上测量负载；本地 Miniflare 的测量不能预测托管环境的延迟。

## 我会被绑定在 Cloudflare 上吗？

生产 Workers 需要 Cloudflare 账户，用 Wrangler 和 Miniflare 做本地开发则不需要。参见 [部署](/docs/getting-started/deployment) 和 [部署数据恢复](/docs/guides/backup-restore)。

## 什么时候该用 FlareBase，而不是 Firebase / Supabase / PocketBase？

FlareBase 适合需要 D1 表 API、TypeScript 访问规则、实时 Room 和原生 Workers 后端的应用。如果需要 PostgreSQL 扩展、从应用客户端执行任意 SQL，或通过公开 API 做跨表事务，选择其他技术栈。

## 什么限制了写入吞吐？

应用写入与认证和运维数据共用主 D1 数据库。它们不会按工作区自动扩展成独立数据库。按应用预期的登录、读取、写入和批写组合做测试。参见 [数据库限额](/docs/database/limits)。

## 能从 Firebase 或 Supabase 迁移吗？

可以，作为一次新部署。[迁移指南](/docs/guides/migration) 说明哪些内容要移植、哪些必须在 FlareBase 之外处理。没有自动的提供方迁移。

## FlareBase 是开源的吗？

是。FlareBase 使用 MIT 许可证。服务端、JavaScript 与 TypeScript SDK、CLI 和管理端都是开源的。

## 可以用于生产吗？

FlareBase 仍在积极开发。用你的负载测试目标部署、授权规则和恢复流程。合并到 `master` 本身不是一次发布。GitHub Packages 的 `canary` 在 CI 通过后更新；`latest` 另行发布。

## FlareBase 使用什么数据库？

每个部署使用一个主 D1 数据库，存放应用表和内部服务。在 `database.tables` 中配置应用表。表 API 支持过滤、关联记录、原子批写和 FTS5 搜索；它不暴露任意 SQL 或内部认证表。

## 多租户如何工作？

在每条被拥有的行上保存租户或工作区 ID，再用访问规则和受信任的写入执行成员关系。如果租户需要分开的物理数据库或故障域，就使用分开的 FlareBase 部署。参见 [数据隔离与多租户](/docs/why-flarebase/data-isolation)。

## 认证如何工作？真的免费吗？

FlareBase 不按月活用户收取许可费。基础设施用量仍由 Cloudflare 计费：

1. 主 D1 绑定（`DB`）存放持久的认证记录，例如用户、会话、OAuth 账户和邮件令牌。
2. OAuth 使用 `AUTH` Durable Object 协调一次性状态和关联续接。它不会回退到 KV。
3. Worker 校验 bearer 令牌签名，并在需要时对照 D1 检查会话权限。普通密码登录不使用 OAuth 协调器。

FlareBase 不按月活收费，但 Cloudflare 基础设施用量仍然适用。认证方式包括邮箱密码、魔法链接、邮箱 OTP、通行密钥（WebAuthn）、14 个 OAuth 提供方、手机短信、匿名登录和 MFA/TOTP。参见 [认证](/docs/authentication)。

## 有哪些 SDK？

FlareBase 提供面向 Web、Node.js 和 React Native 的 JavaScript 与 TypeScript SDK。安装一次 `@eslizn/flarebase`，再导入对应入口。参见 [SDK 概览](/docs/sdks)。

## 访问规则如何工作？

`release: true` 时，缺少的表规则会拒绝对应的客户端操作。规则按能力配置；下面是一张表的策略：

```typescript
access: {
  read(auth, row) { return true },                         // Public read
  insert(auth) { return auth !== null },                    // Authenticated only
  update(auth, row) { return auth?.id === row.authorId },   // Owner only
  delete(auth) { return auth?.role === 'admin' },           // Admin only
}
```

访问规则是打进运行时的 TypeScript 函数，没有 `eval()`。带 Service Key 的 Admin SDK 请求会绕过它们。参见 [访问规则](/docs/server/access-rules)。

## 多个用户可以共享数据吗？

可以。把共享记录和私有记录放在已配置的表里。使用所有者或工作区字段，并为每个范围执行读写规则。参见 [数据隔离与多租户](/docs/why-flarebase/data-isolation)。

## FlareBase 支持全文搜索吗？

支持。FlareBase 使用 SQLite 的 **FTS5** 和 trigram 分词器。这意味着：

- 适用于**所有语言**，包括中日韩
- 子串匹配（不要求精确的词边界）
- 在 `flarebase.config.ts` 里按表配置

```typescript
posts: {
  schema: { title: 'string', body: 'text' },
  fts: ['title', 'body'],   // Enable FTS on these columns
}
```

## 数据库订阅和 Room 如何工作？

FlareBase 提供两套实时系统：

- **数据库订阅** — 对受支持的表查询使用 `onSnapshot()`。提交成功后，Worker 向 Live Durable Object 发送变更通知。重连的客户端重新读取已授权的记录，而不是依赖事件回放。参见 [数据库订阅](/docs/database/subscriptions)。
- **Room** — 由服务端裁决的状态通道，内建成员（在线状态）和信号（发布/订阅）。参见 [Room](/docs/room)。

|                  | 数据库订阅 | Room |
| ---------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| 状态管理 | 客户端驱动（数据库写入触发事件） | 服务端裁决（客户端发送动作，服务端修改状态） |
| 用途 | 实时信息流、仪表盘 | 游戏、协作、协调、聊天 |
| 空闲成本 | $0（Hibernation API） | $0（Hibernation API） |

## 备份如何工作？

FlareBase 不包含备份或恢复命令。部署方的责任见 [部署数据恢复](/docs/guides/backup-restore)。

## 有免费额度吗？

在 **Cloudflare 边缘**：有。可以从 Cloudflare 免费计划开始。FlareBase 的核心服务使用 Workers、Durable Objects、D1 和 KV。R2 也有免费用量，但 Cloudflare 要求在首次使用前单独开通 R2 订阅或计费。

<div className="docs-badge-row">
  <span className="docs-badge docs-badge--free">免费计划</span>
  <span className="docs-badge docs-badge--setup">开通 R2 计费</span>
</div>

| 资源 | 免费计划 | 付费计划（$5/月） |
|----------|-----------|-------------------|
| Workers 请求 | 10 万 / 天 | 1000 万 / 月 |
| DO 请求 | 10 万 / 天 | 100 万 / 月（超出另计） |
| DO SQLite 存储 | 共 5 GB | 5 GB·月（超出另计） |
| D1 读取 | 500 万 / 天 | 250 亿 / 月 |
| R2 存储 | 10 GB | 10 GB（超出另计） |
| KV 读取 | 10 万 / 天 | 1000 万 / 月（超出另计） |

大多数 FlareBase 能力可以在免费计划上使用。实际上，付费计划主要是提高包含用量，而不是解锁另一套核心功能。

更高限额的 Workers 付费计划（$5/月）是**账户级**的：一份订阅覆盖该账户下所有项目的 Workers、D1、DO、R2 和 KV。

## 数据存在哪里？

- **Cloudflare Workers**：D1、R2、KV 和 Durable Objects 位于拥有这次部署的 Cloudflare 账户。Durable Objects 会被放到经常访问的位置附近。R2 由 Cloudflare 分布存储。
- **本地开发**：Miniflare 把状态留在运行 `npm run dev` 的机器上。它不是已部署的数据库。
- **自托管（实验性）**：workerd 容器把状态存在你挂载的 Docker 卷上。它不与 Cloudflare 或 Miniflare 共享数据。

## FlareBase 支持 GDPR 合规吗？

FlareBase 不提供合规认证。合法依据、保留期限和用户请求仍由部署方负责。

- **记录放在哪里**：一次部署的业务和认证记录共用主 D1 数据库。Durable Objects 保存实时状态和按需启用的表存储，不是每个用户一个数据库。
- **删除和导出**：应用代码必须删除或导出一个人的行、文件和会话。删除一个 Durable Object 不会清掉这个人的 D1 记录。
- **独立部署**：租户需要独立数据库和故障域时，再做一个部署。参见 [数据隔离](/docs/why-flarebase/data-isolation)。
