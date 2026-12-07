# FlareBase 仅支持 Cloudflare Workers

状态：已确认仅部署到 Cloudflare，同时移除 Docker 自托管与 `pack`。

## 目标

撤销原 Lean Core 的多平台设计。运行时代码使用 Cloudflare Workers 的绑定和生命周期，保留提供业务语义或保护数据不变量的模块，而不是为不存在的其他平台维持 Ports、Adapters 和 Platforms 三层结构。

## 验收条件

1. 当构建或安装 FlareBase 时，运行时与部署工具不再依赖独立的 `@flarebase/ports`、`@flarebase/adapter-*` 或 `@flarebase/platform-cloudflare` 工作区；发布物也不再打包这些内部工作区。
2. 当 Worker 处理请求或后台事件时，使用 Cloudflare 实现：D1、Durable Objects、R2、KV、Vectorize、Workers 静态资源与限流、Turnstile 和 Cron。涉及授权、事务、游标、连接生命周期和外部服务的必要业务契约不因移除平台层而改变。
3. 当既有业务项目重新构建并部署到 Cloudflare 时，继续使用原配置、已拥有的绑定和持久化数据；不改变 D1／DO 表选择、数据库版本或 Durable Object 迁移标签。REST、SDK、函数和管理端的业务接口保持不变。
4. 当运行 Wrangler 本地开发、集成测试或部署预检时，保留现有入口和验证；本地请求不可因收敛为 Cloudflare 单平台而获得生产代理头的信任。
5. 当发布预构建 Git 包时，移除 `flarebase/platforms/cloudflare` 平台组装入口；文档和变更日志明确提示依赖该入口的自定义 Worker。框架生成的 Worker 入口、CLI 和 SDK 继续由同一 Git 包交付。

## 生产部署范围

6. 当使用新版 CLI 时，不提供 Docker 自托管、`pack` 或 `build-app` 命令。保留 Git 发布包、Cloudflare 部署及 Wrangler 本地开发；不删除已有容器、卷或本地数据。
