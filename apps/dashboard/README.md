# @flarebase/dashboard

## 职责

已部署实例的管理界面，随运行时挂在 `/admin`。

## 边界

界面通过该实例的 `/admin/api` 读写数据。它不单独决定访问规则；规则由运行时按 `release` 执行。Project Info 把 `release: true` 显示为 deny by default，把其他情况显示为 allow by default。

## 入口

侧栏路由：`/`、`/collections/[table]`（由 `config.admin.menu` 按需注册）、`/auth`、`/auth/settings`、`/auth/email-templates`、`/database/tables`、`/database/erd`、`/storage`、`/functions`、`/push`、`/analytics` 及其子页、`/logs`、`/monitoring`、`/docs`、`/settings`。实际前缀是 `/admin`。

`/admin/docs` 渲染本实例的 OpenAPI，不读取框架仓库里的散文。

## 契约

### <a id="overview"></a>总览

首页汇总当前实例。说明链接指向本文件。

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
