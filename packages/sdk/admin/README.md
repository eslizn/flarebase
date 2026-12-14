# @flarebase/admin

业务项目从 `@eslizn/flarebase/admin` 导入。

## 职责

受信服务端上的管理客户端：用户管理、跳过行级规则的表读写、KV、Vectorize、推送发送和分析查询。

## 边界

只运行在能持有 Service Key 的服务端。浏览器、移动端和 SSR 页面不能导入它。没有有效 Service Key 时，服务端按普通调用拒绝特权路由。

## 入口

`createAdminClient`。外部服务传入实例 URL 和 `serviceKey`。业务函数里不传参数时，从运行环境读取 URL 和 Service Key。

## 契约

表写入以 Service Key 身份执行，主表行级 access 规则不再套用。KV 和 Vectorize 仍要求 key 的 scope 覆盖配置里声明的命名空间或索引。推送发送走服务端发送路由，不走设备注册路由。

## 失败

key 缺失、无效或 scope 不够时，服务端返回 401 或 403，客户端抛出 `FlareBaseError`。
