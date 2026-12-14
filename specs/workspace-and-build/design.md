# 工作区与构建流程：设计

- `apps/dashboard` 拥有管理端源码与 Vite 输出；`packages/server` 是打包给业务项目的 Worker 运行时；`packages/cli` 是工具链；SDK 包与跨包测试位于 `packages/sdk`。包名和公开导入不跟随源码路径改名。
- 工作区构建统一由 `pnpm build [@flarebase/package ...]` 调度，pnpm 根据包依赖拓扑排序。CLI 源码开发依赖管理端 workspace；发行脚本把其产物装入运行时，安装后的 CLI 只读取发行包里的路径，不依赖管理端源码或 Vite。
- `pnpm release:stage` 调用相同调度器，按发行包模块构建并装配候选目录。CI 只打包一次，以同一 tarball 测试旧项目和新脚手架，然后校验并发布该 tarball。普通 CI 仍可按包缩小构建范围。
- `init --fullstack` 是新项目的显式入口：npm workspace 根目录只负责编排；Web 用 Vite，API 复用既有初始化与 deploy。旧项目入口不变。
- 根 `dev` 管理两个回环进程，Vite 代理 HTTP 和 WebSocket；独立开发 UI 时 Worker 只跳过业务静态文件，继续提供 API 和管理端。两进程任一个退出则清理另一个。默认生成的开发密钥只用于本地。
- 根 `build` 先生成 Web 静态文件，再运行 FlareBase dry-run，最后使用 Wrangler 在本地输出 Worker；`deploy` 也必须先成功重建 Web，再进入现有部署检查。不会修改已部署业务项目的身份与状态，也不引入跳过权限或迁移校验的发布路径。
