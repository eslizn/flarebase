# FlareBase 首版需求

> 历史归档：适用于 FlareBase 0.5，不作为 1.0 的实施或验收依据。现行标准见 [Lean Core 计划](lean-core-plan.md)。

FlareBase 将 EdgeBase 的框架和管理端迁入当前仓库，由当前仓库维护和交付。

## 验收条件

1. **单仓库维护。** 当维护者检出 FlareBase 的指定源码提交时，应能在同一仓库中获取框架和管理端源码，并按文档构建和测试。设计采用上游 `v0.5.0`（`7e621cb69fd1d6d2bd697e29e9ea1f5394b50733`）作为基线。
2. **从私有 Git 安装框架。** 当业务项目配置好 Git 读取权限和 npm 的 Git 安装设置，并在 `package.json` 的 `dependencies` 中声明同一私有仓库的发布标签时，运行 `npm install` 应得到可直接导入的预构建框架、SDK 和操作工具。业务项目维护自己的 `flarebase.config.ts`、数据模型和函数，通过项目脚本启动后端和管理端。交付流程无需向 npm 注册表发布 FlareBase 自有包。
3. **用项目脚本运行。** 当业务项目执行上游中适用于 FlareBase 的开发、部署、运维或分发操作时，应能通过 `npm run` 调用对应操作，包括便携打包。框架包不提供独立的 `edgebase` 或 `flarebase` 命令入口。依赖上游发布渠道或旧命令入口的操作按 FlareBase 的交付方式替换。
4. **保留框架和管理端。** 当运营者打开已启动实例的 `/admin` 时，应可通过 UI 完成上游已有的管理任务。框架保留上游在所选运行环境支持的数据库、认证、存储、实时订阅、房间、函数、推送和插件等能力。
5. **统一产品命名。** 当业务项目安装并运行 FlareBase 时，包、配置文件、运行目录、品牌化协议字段、部署默认名称、文档和管理端应使用 FlareBase 命名。上游版权、许可及来源说明随源码保留。
6. **支持两种生产部署。** 当业务项目从私有 Git 安装框架并配置目标环境后，应能通过项目脚本本地开发，并部署到 Cloudflare Workers 或通过 Docker 自托管。两条生产路径均应验证 API、`/admin` 及后端数据在重新部署或重建容器后的持久性。平台特有能力遵循上游的运行环境约束。
7. **首版 SDK 限于 JavaScript / TypeScript。** 当业务项目使用 Web、服务端 Admin、SSR、React Auth UI 或 React Native 时，应可使用相应的 FlareBase SDK。其他语言后续按实际接入需求补充。
8. **首版面向新建实例。** 当业务项目首次部署 FlareBase 时，应能创建自己的资源和数据目录。接管 EdgeBase 实例、导入 EdgeBase 备份及兼容旧 EdgeBase SDK 均不在首版范围内。同一 FlareBase 实例的重部署和持久化仍按第 6 项验收。

## 后续文档

[技术设计](./design.md) · [实施清单](./tasks.md)
