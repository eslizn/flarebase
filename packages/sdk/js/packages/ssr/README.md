# @flarebase/ssr

业务项目从 `@eslizn/flarebase/ssr` 导入。

## 职责

在服务端渲染里保存当前用户的会话 Cookie，并按该用户调用 FlareBase。

## 边界

身份是当前 Cookie 用户，不是 Service Key。表和存储仍然经过这个用户的访问规则。不要把 Service Key 交给这个客户端。

## 入口

`createServerClient`。调用方提供 `cookies.get`、`cookies.set` 和 `cookies.delete`。

## 契约

刷新和清除会话时只改调用方传入的 Cookie 存储。随后的 `table()` 等调用带上这个用户的令牌。

## 失败

Cookie 缺失或服务端拒绝该用户时，请求失败并抛出 `FlareBaseError`，不会降级成管理员身份。
