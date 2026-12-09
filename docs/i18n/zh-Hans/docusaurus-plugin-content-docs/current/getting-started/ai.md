---
sidebar_position: 5
title: 让 AI 使用 FlareBase
---

# 让 AI 使用 FlareBase

按 [快速开始](/docs/getting-started/quickstart) 安装并初始化 `@eslizn/flarebase`。初始化会在 `AGENTS.md` 和 `.github/copilot-instructions.md` 中写入项目指引。

用 `flarebase.config.ts`、`functions/` 和项目脚本向编程代理说明这个应用。按运行时选择 SDK 入口。

- 浏览器代码使用 `@eslizn/flarebase/web`。
- React Native 应用使用 `@eslizn/flarebase/react-native`。
- 受信任的后端自动化使用 `@eslizn/flarebase/admin`，并把 Service Key 留在服务端。
- 代表当前会话行事的服务端代码使用 `@eslizn/flarebase/ssr`。

用 `npm run flarebase -- --help` 查看项目命令。配置和访问规则见 [配置参考](/docs/server/config-reference)。
