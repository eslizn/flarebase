---
sidebar_position: 0
slug: /getting-started
---

# 简介

**FlareBase** 是面向 Cloudflare Workers 的 TypeScript 后端，提供认证、结构化表访问、实时能力、对象存储和服务端函数。用 Wrangler 和 Miniflare 开发。可以部署到托管的 Cloudflare Workers，也可以在官方 workerd 容器上运行兼容的单机项目。

## 一个主数据库

在 `database.tables` 中定义应用表。每个部署使用一个主 D1 绑定，存放业务表、认证和控制状态。Durable Objects 处理 Live 和 Room 这类有状态能力，它们不是按租户划分的数据库。用访问规则隔离工作区的行；需要独立资源时分开部署。参见 [数据隔离](/docs/why-flarebase/data-isolation)。

## 选择运行位置

| 方式 | 从这里开始 | 运行时 |
|---|---|---|
| **本地开发** | `npm run dev -- --env-file .env.local` | Wrangler 的 Miniflare，本地状态相互隔离 |
| **Cloudflare Workers** | `npm run flarebase -- deploy --env-file .env.worker` | Cloudflare 托管的绑定和基础设施 |
| **自托管（实验性）** | [构建镜像](./workerd-self-host.md) | 官方独立 workerd 镜像和一个持久卷 |

上面的文件名是示例，不是默认值。从唯一的 `.env.example` 出发，为每个实例显式选择私有输入。进程变量、密钥处理和默认行为见 [运行时变量与密钥](/docs/getting-started/configuration#runtime-variables-and-secrets)。

## 核心能力

- **数据库** — 主 D1 存储，支持类型化查询、引用展开、全文搜索，以及同一张表内的原子写入。公开 API 不执行原始 SQL。

- **认证** — 邮箱密码、OAuth（14 个提供方：Google、GitHub、Apple、Discord、Microsoft、Facebook、Kakao、Naver、X、Reddit、Line、Slack、Spotify、Twitch）和匿名登录。密码使用 Web Crypto API 的 PBKDF2 哈希。

- **数据库订阅** — 基于 WebSocket 的 `onSnapshot` 订阅，带服务端过滤。使用 Hibernation API 降低空闲成本。

- **Room** — 由服务端裁决的状态同步，内建成员（在线状态）和信号（发布/订阅）。适合多人、协作、协调和实时流程。

- **存储** — 基于 R2 的文件存储，支持签名 URL、可续传的分片上传，以及按桶设置的访问规则。

- **函数** — 数据库触发器（`insert`、`update`、`delete`）、认证触发器（`beforeSignUp`、`onTokenRefresh` 等）、定时函数和 HTTP 端点。

- **推送通知** — 注册设备，并通过 FCM 发给用户、主题或设备。发送使用 Service Key API。

- **管理端** — `/admin` 上的管理界面，用于浏览数据、管理用户和观察后端。

## 架构

```
Client SDK ──→ Worker (Hono) ──→ D1 (primary business and auth database)
                               ──→ Durable Objects (realtime, rooms, OAuth coordination, logs)
                               ──→ R2 (file storage)
                               ──→ KV (ephemeral state and caches)
```

本地开发使用 `npm run dev -- --env-file .env.local`。Wrangler 会在本地模拟 D1、KV 和 R2 等绑定。

## SDK

FlareBase 提供面向 Web、Node.js 和 React Native 的 JavaScript 与 TypeScript SDK。安装一次 `@eslizn/flarebase`，再按运行时导入对应入口。参见 [SDK 概览](/docs/sdks)。

## 下一步

- [**快速开始**](/docs/getting-started/quickstart) — 五分钟内跑起来
- [**让 AI 使用 FlareBase**](/docs/getting-started/ai) — 把代理引到正确的 SDK 和信任边界
- [**配置**](/docs/getting-started/configuration) — 编写 `flarebase.config.ts`
- [**部署**](/docs/getting-started/deployment) — 选择部署方式
