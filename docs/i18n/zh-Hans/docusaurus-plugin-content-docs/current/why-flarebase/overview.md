---
sidebar_label: 概览
slug: /why-flarebase
title: 为什么选择 FlareBase？
sidebar_position: 0
---

# 为什么选择 FlareBase？

FlareBase 是面向 Cloudflare Workers 的开源后端。它在一个 TypeScript 项目里提供认证、主 D1 数据库、对象存储、实时能力和函数。Durable Objects 支持 Room、Live，以及按需使用 SQLite 的业务表。

## 一份业务表目录

应用表放在 `database.tables` 下，默认使用 D1。设置 `storage: 'do'` 的表使用一个专用的 SQLite Durable Object，不是每个租户一个数据库。认证和控制状态留在 D1 中，不通过表 API 暴露。应用访问规则在用户和工作区之间做逻辑隔离。租户共享容量，所以要测量有代表性的负载；需要独立资源时分开部署。

[数据隔离](/docs/why-flarebase/data-isolation) · [成本分析](/docs/why-flarebase/cost-analysis)

## 本地开发，部署到 Cloudflare

```bash
npm run flarebase -- dev --env-file .env.local
npm run flarebase -- deploy --env-file .env.worker
```

从 `.env.example` 为每个实例建立单独的私有文件。1.0 部署需要自己的 Cloudflare 资源，不会接管 0.5 部署。切换流量前阅读 [迁移指南](/docs/guides/migration)。

## 内建的多人 Room

FlareBase Room 用 Durable Objects 协调实时应用状态：

- **服务端裁决的状态** — 客户端发送动作，服务端校验并修改状态
- **增量广播** — 只发送变化的字段，不发送完整状态
- **三块状态** — 共享、玩家（私有）、仅服务端

[了解 Room →](/docs/room)

---

## 契约和漂移防护

FlareBase 让有规范支撑的 HTTP 接口贴近服务端实现。Hono 路由和 Zod schema 生成 OpenAPI 文档，再生成各 SDK 共用的传输核心。

```
Server route definition (Hono + Zod)
    │
    ├──→ Runtime validation       (where a route declares a Zod schema)
    ├──→ OpenAPI document         (spec-backed routes)
    ├──→ Generated SDK cores      (HTTP method/path/query/body bindings)
    └──→ Generated smoke tests    (regenerated and diff-checked in CI)
```

公开的 SDK 客户端还包含手写行为，例如令牌存储、认证副作用、数据库订阅、Room、推送、验证码和应用函数辅助方法。这些接口需要单独实现和测试；只靠代码生成不能保证它们一致。

**新增一个有规范支撑的端点时**，仓库流程是：

| 步骤 | 发生什么 |
| --- | --- |
| 定义路由和 schema | 服务端拥有运行时行为和 OpenAPI 契约 |
| 重新生成 | 从 OpenAPI 更新 SDK HTTP 核心和生成的冒烟测试 |
| 暴露公开行为 | 需要时更新手写的客户端入口 |
| 增加一致性覆盖 | 按语言编写覆盖公开接口的测试 |
| 运行 CI 漂移检查 | 重新生成后，已提交的生成路径必须保持干净 |

**对你意味着：**

- **生成的传输层漂移不容易漏掉。** CI 会重新生成核心和冒烟测试，并拒绝已提交输出的差异。
- **路由 schema 声明了契约的地方，运行时输入会被校验。**
- **公开客户端是否一致，靠测试而不是假设。** 手写的平台行为由 SDK 单元测试、端到端测试和角色契约覆盖。
- **性能和安全有专门检查。** 结果属于那一次提交和那一次 CI，不是永久的全面认证。

因此，生成的核心让 HTTP 契约漂移变得困难；它不会让每个公开 SDK 接口自动相同。具体模型和已入库的证据见 [SDK 架构](/docs/sdks/architecture) 和 [SDK 验证矩阵](/docs/sdks/verification-matrix)。

---

## JavaScript 与 TypeScript SDK

FlareBase 提供面向 Web、Node.js 和 React Native 的 JavaScript 与 TypeScript SDK。安装一次 `@eslizn/flarebase`，再导入对应入口。参见 [SDK 概览](/docs/sdks)。

---

## 为什么也适合 AI 编程

这套架构也让 FlareBase 适合 AI 辅助开发。后端不必拆到控制台点击、策略 DSL 和项目外状态里；更多契约留在代码中。

Schema、访问规则、钩子、函数和类型生成可以留在同一个仓库、同一套 TypeScript 流程里。代理可以用一次补丁更新后端，审查、diff 和迭代都更简单。

把代理引到正确 SDK 和信任边界的实用规则，见 [让 AI 使用 FlareBase](/docs/getting-started/ai)。
