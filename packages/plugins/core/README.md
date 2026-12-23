# @flarebase/plugin-core

业务项目从 `@eslizn/flarebase/plugin` 导入 `definePlugin`。

## 职责

把插件写成工厂函数：调用时收下配置，返回挂到 `defineConfig({ plugins })` 的 `PluginInstance`。

## 边界

插件表写进主库，使用声明的表名，不带插件名前缀，也没有独立数据库。`dbBlock` 和 `provider` 不能再出现在定义里。

## 入口

`definePlugin`、`FLAREBASE_PLUGIN_API_VERSION`，以及测试用的 `createMockContext`。

## 契约

未声明 `pluginApiVersion` 时使用 `@flarebase/shared` 的 `CURRENT_PLUGIN_API_VERSION`。函数和认证、存储钩子在运行前把 `pluginConfig` 放进 context，服务端不必理解每个插件的配置类型。

插件函数、表、钩子和 `adminMenu` 随后跟业务项目自己的函数、表、钩子和 `config.admin.menu` 使用同一套运行时规则（应用配置中的同 `id` 菜单项优先覆盖插件贡献项）。

## 失败

定义里出现 `dbBlock` 或 `provider` 时，`definePlugin` 立即抛出，不会生成实例。钩子和访问规则的 HTTP 错误跟业务项目相同。
