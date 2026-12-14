# @flarebase/ssr

业务项目从 `@eslizn/flarebase/ssr` 导入。

## 职责

在服务端渲染里保存当前用户的会话 Cookie，并按该用户调用 FlareBase。

## 边界

身份是当前 Cookie 用户，不是 Service Key。表和存储仍然经过这个用户的访问规则。传入已移除的 `serviceKey` 选项会在创建客户端时抛错。需要特权操作时，在独立的受信服务端代码中使用 `@eslizn/flarebase/admin` 的 `createAdminClient`。

## 入口

`createServerClient`。调用方提供 `cookies.get`、`cookies.set` 和 `cookies.delete`。

## 契约

每个请求单独创建客户端；同一客户端的并发调用只刷新一次，不与其他客户端共享刷新状态。清除或替换会话后，迟到的刷新不会写回旧 Cookie。随后的 `table()` 等调用使用当前用户的令牌。

`getUser()` 只解码 Cookie 里的声明，不验证签名，不能用来做服务端授权判断。

## 失败

没有会话 Cookie 时不携带用户令牌；需要登录的资源会拒绝请求。服务端拒绝访问时抛出 `FlareBaseError`，不会降级成管理员身份。
