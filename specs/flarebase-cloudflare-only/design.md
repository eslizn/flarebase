# Cloudflare Workers 单平台设计

- Worker 直接消费 `Env` 中的 Workers 绑定。复杂的 D1／DO 查询、R2 条件写、OAuth 状态协调和定时投递逻辑继续由对应模块实现；不保留跨平台预设。
- CLI 直接使用 Cloudflare 资源管理和 Wrangler；Worker 侧销毁不引入 Node CLI。保留资源归属核验和原迁移顺序。
- 删除自托管启动器、控制路由、打包命令和专用信任分支。保留本地代理的受控开发路径；公开请求不会因为传入转发头而改变安全源或客户端身份。
- 构建、测试和发布以 Workers／Wrangler 为准；使用既有行为测试和隔离安装验证。
