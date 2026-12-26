# @flarebase/shared

业务项目从发行包的 `@eslizn/flarebase` 导入本包。

## 职责

定义业务项目写进 `flarebase.config.ts` 的配置形状，以及 `defineConfig`、`defineFunction`、`defineActor`。

## 边界

这里只有类型和校验，不执行请求。运行时执行显式声明的规则，`release` 决定表和存储缺省规则的行为。Service Key 不得出现在浏览器、移动端或其他不受信任的客户端。

## 入口

`defineConfig`、`defineFunction`、`defineActor`，以及表、存储、认证、房间、推送的 access / hooks 读取函数。字段形状以 `src/config.ts` 为准。

## 契约

`release` 默认 `false`。`false` 时运行时放行未声明的访问规则；`true` 时未声明的规则拒绝访问。

Service Key 约束只支持过期时间（`expiresAt`）、环境（`env`）和来源 IP 网段（`ipCidr`）。多个约束必须同时满足；不能识别的约束不会授予权限。

表钩子挂在 `handlers.hooks`。`beforeInsert`、`beforeUpdate`、`beforeDelete` 抛出即拒绝该次写入；`beforeInsert` / `beforeUpdate` 的返回值会并进待写入记录，并再次做 schema 校验。`afterInsert`、`afterUpdate`、`afterDelete` 在提交成功后通过 `waitUntil` 执行，失败只记日志，不改变已经返回的响应。`onEnrich` 在读响应发出前按行执行，可以改返回记录。

存储钩子只接收文件元数据，不接收文件正文。`beforeUpload` 可以返回要合并的自定义元数据，抛出即拒绝上传。经由 Worker 代理的签名上传/下载 URL 路由同样会运行对应的 `before*`/`after*` 存储钩子。

`auth.handlers.email.onSend` 可以替换主题和 HTML。运行时只等 5 秒；抛出或超时会拒绝这次发信。短信 `onSend` 同样只等 5 秒。

实时订阅过滤器（`live-filter`）的范围比较（`>`、`>=`、`<`、`<=`）仅比较有限数值，SQL 快照查询则遵循 SQLite 列排序规则。

`id`、`createdAt`、`updatedAt` 不能在 schema 里改类型。`_fts` 和 `_fts_text` 是内部列，不能当业务字段。

插件表进入主库，使用声明的表名。插件定义里的 `dbBlock` 和 `provider` 已删除，传入会在 `definePlugin` 时抛出。

`frontend.directory` 指向预构建的静态 Web 文件，以 FlareBase 配置所在的业务后端项目目录为基准；如前后端并列，可指向 `../web/dist`。它不运行 Web 构建工具，也不挂载动态 SSR。业务静态站点与内置管理端是不同的产物。

`admin.menu` 支持注册三种一级侧栏菜单：`kind: 'table'`（默认，路由 `/admin/collections/[id]`）、`kind: 'page'`（路由 `/admin/pages/[id]`，挂载 Web Component 或安全 iframe）、`kind: 'link'`（站内或 `http(s)` 外链），同时完整保留 `Database -> Tables`。插件也可通过 `PluginInstance.adminMenu` 贡献菜单项（同 `id` 时应用配置优先）。菜单项可通过 `section` 声明自定义分组标题，或通过 `builtinSection`（`'auth' | 'database' | 'storage' | 'functions' | 'push' | 'analytics' | 'monitoring' | 'system'`）直接插入对应内置侧栏分组末尾；两者互斥，同时设置会在校验时抛出。表菜单项支持 `operations`（CRUD/导入/导出/复制开关，服务端同步校验）、`columns` / `hideUnspecifiedColumns`、`filters`、`views`、`defaultSort`、`pageSize`、`actions`（`row`/`bulk`/`page` 参数表单、确认框、条件显隐与服务端 handler 或链接）、`customTabs`、`slots`（`header`/`detailFooter`）与 `handlers`（`list`/`create`/`update`/`delete` 覆写）。`admin.extensions` 指定预构建静态 JS/Web Component 模块目录，挂在 `/admin/extensions/`。`HookCtx` 额外暴露只读 `source`（`'api' | 'admin' | 'serviceKey'`）和 `adminId`。

`admin.i18n` 支持声明管理端语言列表（`locales`，默认 `['en', 'zh-CN']`）、回退语言（`defaultLocale`，未设置时前端按浏览器语言自动探测）和消息词典（`messages`，支持自定义业务键以及覆盖内置框架文案）。`admin.menu` 下的用户可见文本字段及 action `result.message` 均支持 `LocalizedString`（`string | Record<string, string>`），`resolveAdminI18n` 与 `resolveLocalizedString` 负责校验与按语言解析；服务端通过 `X-FlareBase-Locale` / `Accept-Language` 解析 `AdminMenuRuntimeContext.locale`。

## 失败

配置校验失败时抛出错误，启动或部署在写入前停止。钩子和规则的 HTTP 错误由 `@flarebase/server` 产生。
