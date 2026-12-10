# @flarebase/web

业务项目从 `@eslizn/flarebase/web` 导入。

## 职责

浏览器里的客户端。用它做用户会话、受访问规则约束的表读写、数据库 Live、房间、存储、函数、分析和推送注册。

## 边界

只用于不受信任的客户端。不要把 Service Key 放进这个包的调用里。特权操作用 `@eslizn/flarebase/admin`。当前请求的 Cookie 会话用 `@eslizn/flarebase/ssr`。

## 入口

`createClient`。房间协作的可选 peer 是 `yjs`。

## 契约

客户端发出的表和存储操作由运行时按用户身份和 `release` 判定。数据库 Live 订阅的是服务端已经提交的变更。验证码 token 由页面上的 Turnstile 控件取得，配置不完整时公开配置不会提供 site key。

## 失败

服务端 401、403 和校验错误通过 `FlareBaseError` 抛给调用方。网络失败同样抛出，不返回空数据冒充成功。
