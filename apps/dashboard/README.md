# @flarebase/dashboard

## 职责

已部署实例的管理界面，随运行时挂在 `/admin`。

## 边界

界面通过该实例的 `/admin/api` 读写数据。它不单独决定访问规则；规则由运行时按 `release` 执行。Project Info 把 `release: true` 显示为 deny by default，把其他情况显示为 allow by default。

## 入口

侧栏路由：`/`、`/collections/[table]`（由 `config.admin.menu` 的 `table` 项注册，可按菜单 `id` 区分同一张表的不同视图）、`/pages/[id]`（由 `kind: 'page'` 注册的自定义管理页面）、外部或站内链接（`kind: 'link'`）、`/auth`、`/auth/settings`、`/auth/email-templates`、`/database/tables`、`/database/erd`、`/storage`、`/functions`、`/push`、`/analytics` 及其子页、`/logs`、`/monitoring`、`/docs`、`/settings`。实际前缀是 `/admin`。

`/admin/docs` 渲染本实例的 OpenAPI，不读取框架仓库里的散文。

## 契约

### <a id="overview"></a>总览

首页汇总当前实例。说明链接指向本文件。

### <a id="admin-menu"></a>自定义菜单与数据页扩展

- `config.admin.menu`（以及插件 `adminMenu`，应用侧同 `id` 覆盖插件定义）支持 `table`、`page`、`link` 三类入口。
- 设置 `builtinSection`（`'auth' | 'database' | 'storage' | 'functions' | 'push' | 'analytics' | 'monitoring' | 'system'`）的菜单项会按声明顺序追加到对应内置侧栏分组末尾（不会在 `Auth` 上方生成重复自定义分组），且面包屑与命令面板均显示该内置分组的本地化标题；`builtinSection` 与自定义 `section` 互斥。
- `Database → Tables`（`/admin/database/tables`）始终保留完整的 4 个 tab 与不受限的 CRUD 与 CSV 导入，默认关闭 CSV/JSON 导出（`config.admin.menu` 的 `table` 视图默认开启 `operations.export: true`）。
- `table` 菜单入口（`/admin/collections/[id]`）支持：
  - `operations`（`create` / `update` / `delete` / `import` / `export` / `duplicate`）开关，服务端在带 `?menu=` 时也会拒绝被禁用的写/导入操作（`403`）；
  - `columns` 列顺序、标题、宽度、格式（`badge` / `currency` / `date` / `code` / `masked` / `image` / `link` 等）、表单 `readonly` / `hideInForm` / `widget: 'textarea'` / `placeholder` / `helpText` 及 `hideUnspecifiedColumns`；
  - `views` 预设筛选视图、`filters` 快捷字段筛选、`defaultSort`、`pageSize`；
  - `actions` 自定义 `row` / `bulk` / `page` 操作（支持 `confirm`、参数化 `fields`、条件 `when`、安全 `href` 模板或服务端 `handler` -> `POST /admin/api/data/menu/{menuId}/actions/{actionId}`）；
  - `customTabs` 与 `slots.header` / `slots.detailFooter` 扩展插槽。
- `config.admin.extensions` 声明的静态 ES/Web Component 模块在构建时复制到 `/admin/extensions/` 并由运行时直接提供静态资源（不回退到 SPA `index.html`）；扩展宿主页向自定义元素提供 `el.flarebase`（`fetch`、`runAction`、`toast`、`navigate`、`refresh`、`basePath`、`locale`、`setLocale`、`t`、`tText`、`onLocaleChange`）、`el.context`、`el.props`，不暴露 refresh token，不挂载全局 `window.__FLAREBASE_ADMIN__`，也不使用 `{@html}`。`iframeSrc` 仅允许同源相对路径、`https://` 或本地 `http://localhost|127.0.0.1` 并以 `sandbox` 挂载；同源 `iframeSrc` 会省略 `allow-same-origin` 以防止沙箱逃逸。

### <a id="i18n"></a>国际化（i18n）

- 框架内置 `en` 与 `zh-CN` 语言包，覆盖侧栏、顶栏、登录页以及所有内置管理页面。未显式选择语言时按浏览器 `navigator.language` 自动检测（或回退到 `config.admin.i18n.defaultLocale` / `'en'`）。
- 顶栏与登录页提供语言切换器（`LocaleSwitcher`），切换后实时更新界面并持久化到 `localStorage`（`flarebase_admin_locale`），同时同步 `<html lang>` 并在 `/admin/api` 请求中附加 `X-FlareBase-Locale` 请求头。
- 业务与插件菜单文案同时支持两种方式：
  - 内联 `LocalizedString`（`string | Record<string, string>`），例如 `{ en: 'Orders', 'zh-CN': '订单' }`；
  - `config.admin.i18n.messages` 词典，既支持 `$t:key` 显式引用，也支持裸自定义键名与覆盖框架内置翻译键。
- Web Component 扩展可通过 `el.flarebase.locale`、`setLocale(locale)`、`t(key, params?, fallback?)`、`tText(value, params?)`、`onLocaleChange(cb)` 读取或响应语言变更，并在切换语言时接收元素级 `flarebase:locale-change` 事件（不会重新挂载自定义元素）。

### <a id="analytics"></a>分析

分析页读取管理端分析接口。查询日志和事件的权限在服务端路由，不在页面里放宽。

### <a id="monitoring"></a>监控

日志和 Live 页观察当前实例。它们不改写访问规则。

### 存储

概览只列出已配置的桶；浏览桶或文件夹不会触发全桶统计。点击某个桶的“Calculate stats”才扫描该桶，显示对象数量和总容量。统计进行时仍可浏览其他桶；失败可单独重试，已有结果可手动刷新。

在文件夹中上传时，默认对象键是当前前缀加文件名，批量上传也一样。单文件的自定义 key 是相对桶根的完整键，不会再拼当前前缀。分享和下载保留键里的空格、百分号等字符。

### <a id="schema"></a>表结构

表和 ERD 页展示业务表。表的存储方式和规则以 `flarebase.config.ts` 为准。

### <a id="erd"></a>ERD

ERD 是表关系的视图，不单独保存一份 schema。

## 失败

接口错误显示服务端返回的状态和消息。JSON 请求、文件上传、下载和图片预览遇到 401 时都只在原管理会话内尝试刷新并重试一次；切换账号或重新登录不会重放旧请求。OpenAPI 页拿不到管理端 access token 时停留在错误状态，不把 refresh token 交给文档 iframe。
