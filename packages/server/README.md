# @flarebase/server

运行时按 `src/lib/route-domains.ts` 挂载路由。HTTP 形状以同目录的 `openapi.json` 为准。

## 职责

执行已安装配置：认证、表、存储、函数、房间、推送和其余路由。

## 边界

用户会话只能做访问规则允许的事。有效 Service Key 按声明的 scope 执行特权操作，不能靠空头或错误的 key 绕过规则。管理端 `/admin/api` 使用管理端会话，并以特权身份访问业务表，不再套用行级 access 规则。

## 入口

| 挂载 | 锚点 |
| --- | --- |
| `/api/health` | `health` |
| `/api/auth` | `auth` |
| `/api/auth/admin` | `auth-admin` |
| `/api/auth/oauth` | `oauth` |
| `/api/db` 表路由 | `database` |
| `/api/db` Live | `database-live` |
| `/api/schema` | `schema` |
| `/api/storage` | `storage` |
| `/api/functions` | `functions` |
| `/api/kv` | `kv` |
| `/api/vectorize` | `vectorize` |
| `/api/config` | `config` |
| `/api/captcha` | `captcha` |
| `/api/push` | `push` |
| `/api/room` | `room` |
| `/api/analytics` | `analytics` |
| `/admin/api` | `admin-api` |

## 契约

### <a id="health"></a>健康检查

`GET /api/health` 不需要身份，返回进程可用。

### <a id="auth"></a>认证

用户注册、登录和会话走 `/api/auth`。带 `auth:*:*:bypass` scope 的有效 Service Key 跳过认证速率限制和验证码。无效 key 不会被当成跳过。

### <a id="auth-admin"></a>用户管理

`/api/auth/admin` 管理用户，和普通用户会话分开。

### <a id="oauth"></a>OAuth

OAuth 回调走 `/api/auth/oauth`。请求里仅仅出现 Service Key 头不够，key 必须校验通过才会跳过验证码。

### <a id="email"></a>邮件

认证邮件经 `auth.handlers.email.onSend`。钩子抛出、超时或邮件提供方发送失败时，这次发信失败，认证操作不会假装已经发出。

### <a id="database"></a>表

主表规则见 `evaluatePrimaryTableRule`。规则为 `true` 时放行。函数规则抛出、返回非 `true`，或 50 毫秒内没有得到布尔值，都视为拒绝。未声明规则时，`release` 不是 `true` 则放行，是 `true` 则拒绝。有效 Service Key 跳过这套行级规则。

`before*` 钩子拒绝时，写入不会提交。`after*` 钩子在提交之后运行，失败不回滚已返回的记录。

表默认使用主 D1。`storage: 'do'` 的表使用独立 SQLite Durable Object。跨表 related search 要求相关表都在 D1 上，否则返回 400。

### <a id="database-live"></a>数据库 Live

提交后的表变更发布到 `dblive:<table>`，单行变更还可以是 `dblive:<table>:<docId>`。钩子里的自定义广播不能占用表频道，只能使用 `dblive:$broadcast:<name>` 这类自定义频道。

### <a id="schema"></a>Schema

`GET /api/schema` 默认关闭。`api.schemaEndpoint` 未开启时返回 404。设为 `'authenticated'` 时，没有用户会话也没有有效 Service Key 则返回 401。响应只包含业务表名和是否启用全文检索。

### <a id="storage"></a>存储

桶必须先在配置里声明。内部保留桶名返回 404。未声明规则时，`release` 不是 `true` 则放行，是 `true` 则 403 `access-denied`。规则返回 false、抛出，或字符串表达式无法识别，都是 403。无效 Service Key 是 401；没有 key 时继续走规则。

`beforeUpload`、`beforeDelete`、`beforeDownload` 阻塞当前请求。`beforeUpload` 可以返回要合并的自定义元数据。`after*` 经 `waitUntil` 执行，失败只记日志。预签名直传不经过这些钩子。

### <a id="functions"></a>函数

HTTP 函数按 `functions/` 的文件路径匹配，包含动态段和 `_middleware.ts`。`auth: 'user'` 要求用户会话。`auth: 'serviceKey'` 要求带该函数 scope 的有效 Service Key，否则 401。有效 Service Key 跳过该函数自己的速率限制。函数用 `FunctionError` 返回约定的状态码。

### <a id="kv"></a>KV

只接受配置里声明的命名空间，并且需要对应 scope 的 Service Key。内部 KV 绑定不从这条路由暴露。客户端 SDK 不能调用。

### <a id="vectorize"></a>Vectorize

只接受配置里声明的索引，并且需要对应 scope 的 Service Key。本地没有 Vectorize 绑定时，路由返回带警告的占位结果，而不是静默写成空索引。

### <a id="config"></a>公开配置

`GET /api/config` 不需要身份。只有验证码配置完整且绑定了主机名时才返回 site key。配置不完整时不广告控件，避免保护路由实际上跳过验证码。

### <a id="captcha"></a>验证码

挑战参数只接受运行时列出的 action、appearance、size 和 bridge。有效且带 `auth:*:*:bypass` 的 Service Key 可以跳过验证码。

### <a id="push"></a>推送

设备注册和注销使用用户会话。发送、广播和查询令牌使用 Service Key。投递走 FCM。

### <a id="room"></a>房间

一个房间 ID 对应一个 actor。ID 必须通过 `isRoomId`，长度不超过 `MAX_ROOM_ID_BYTES`。访问规则和生命周期钩子的形状在 `@flarebase/shared`。

### <a id="analytics"></a>分析

`POST /api/analytics/track` 接受用户、Service Key 或匿名事件。查询日志和自定义事件需要 Service Key。管理端自己的分析查询走 `/admin/api`，不走这条路由。

### <a id="admin-api"></a>管理端 API

`/admin/api` 要求管理端会话。它以特权身份读写业务表，不再套用行级 access 规则。

## 失败

拒绝访问是 403，身份无效是 401，未配置或关闭的资源是 404。函数错误使用 `FunctionError` 的状态码。邮件提供方失败是 502 `email-delivery-failed`。钩子拒绝是 403 `hook-rejected`。
