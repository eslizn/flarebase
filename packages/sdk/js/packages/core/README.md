# @flarebase/core

业务项目一般不直接依赖本包。`web`、`admin`、`ssr` 和 `react-native` 在它上面加运行环境。

## 职责

与运行环境无关的 HTTP 客户端、表查询、存储和函数调用。

## 边界

本包不选择信任边界。谁在调用、带的是用户令牌还是 Service Key，由上层 SDK 决定。仓库里的 `packages/sdk/contracts/role-contracts.json` 只登记端到端测试角色，不是运行时契约。

## 入口

`HttpClient`、表查询、`StorageClient`、`FunctionsClient`，以及由 OpenAPI 生成的 `DefaultDbApi`。

## 契约

请求按调用方给出的基址和令牌发送。存储分片上传失败时抛出 `ResumableUploadError`，不把未完成的上传报告成成功。

## 失败

HTTP 错误解析为 `FlareBaseError`。服务端返回 `slug` 时原样保留；只有旧认证错误码时也能读取语义标识，例如过期访问令牌是 `token-expired`，会话校验暂不可用是 `auth-authority-unavailable`（503，不表示需要重新登录）。带用户令牌的请求收到 401 时，只有拿到刷新后的令牌才重发一次；没有可用令牌时保留原始 401，刷新失败时抛出刷新错误，不改用匿名身份重试。无法连接时抛出网络错误。
