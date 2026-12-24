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

用户注册、登录和会话走 `/api/auth`。带 `auth:*:*:bypass` scope 的有效 Service Key 跳过认证速率限制和验证码。无效 key 不会被当成跳过。`release` 不是 `true` 时，可选认证路由收到无效或畸形的用户 JWT 会降级为匿名请求；`release: true` 时拒绝无效凭据。

托管构建和独立 workerd 构建不会为调试把邮件令牌、操作链接或短信验证码交给请求方，`release: false` 也不例外。未配置投递方时，支持本地调试的流程只在 `flarebase dev` 的非 release 构建、请求主机和来访地址都为回环时回显。专用测试构建另有独立开关。普通用户的密码重置申请不使用本地回显，以免暴露账号是否存在。

### <a id="auth-admin"></a>用户管理

`/api/auth/admin` 管理用户，和普通用户会话分开。导入和登录使用相同的验证预算：PBKDF2-SHA256 最多 600,000 次，bcrypt cost 最高 12（含边界）。不保存格式无效或超限的哈希；没有可用明文密码作为后备时，该条导入报错。两者都不提供时仍可导入无密码用户。已有账号的哈希超限时，密码登录返回通用的无效凭据错误，需通过密码重置恢复。新密码仍使用 100,000 次 PBKDF2，不自动重写存量记录。

### <a id="oauth"></a>OAuth

OAuth 回调走 `/api/auth/oauth`。请求里仅仅出现 Service Key 头不够，key 必须校验通过才会跳过验证码。

### <a id="email"></a>邮件

认证邮件经 `auth.handlers.email.onSend`。钩子抛出、超时或邮件提供方发送失败时，这次发信失败，认证操作不会假装已经发出。

### <a id="database"></a>表

主表规则见 `evaluatePrimaryTableRule`。规则为 `true` 时放行。函数规则抛出、返回非 `true`，或等待异步结果超过 50 毫秒，都视为拒绝；该定时器不能中断同步 JS。函数型读规则在过滤后的候选行上求值：扫描超过 4,000 行或 5 秒时返回 503，不返回部分计数。可收窄过滤条件，普通分页拿够数据即可停止。未声明规则时，`release` 不是 `true` 则放行，是 `true` 则拒绝。有效 Service Key 跳过这套行级规则。

`before*` 钩子拒绝时，写入不会提交。`after*` 钩子和数据库触发器在提交之后尽力执行，失败不回滚、不持久重试。表钩子发送推送时，部分设备投递失败会汇总记日志，不记录设备令牌。

表默认使用主 D1。`storage: 'do'` 的表使用独立 SQLite Durable Object。跨表 related search 要求相关表都在 D1 上，否则返回 400。

### <a id="database-live"></a>数据库 Live

提交后的表变更发布到 `dblive:<table>`，单行变更还可以是 `dblive:<table>:<docId>`。钩子里的自定义广播不能占用表频道，只能使用 `dblive:$broadcast:<name>` 这类自定义频道。

### <a id="schema"></a>Schema

`GET /api/schema` 默认关闭。`api.schemaEndpoint` 未开启时返回 404。设为 `'authenticated'` 时，没有用户会话也没有有效 Service Key 则返回 401。响应只包含业务表名和是否启用全文检索。

### <a id="storage"></a>存储

桶必须先在配置里声明。内部保留桶名返回 404。未声明规则时，`release` 不是 `true` 则放行，是 `true` 则 403 `access-denied`。规则返回 false、抛出，或字符串表达式无法识别，都是 403。无效 Service Key 是 401；没有 key 时继续走规则。

`beforeUpload`、`beforeDelete`、`beforeDownload` 阻塞当前请求。`beforeUpload` 可以返回要合并的自定义元数据。`after*` 经 `waitUntil` 执行，失败只记日志。经 Worker 代理的签名上传和下载请求同样执行这些 `before*`/`after*` 钩子。

### <a id="functions"></a>函数

HTTP 函数按 `functions/` 的文件路径匹配，包含动态段和 `_middleware.ts`。`auth: 'user'` 要求用户会话。`auth: 'serviceKey'` 要求带该函数 scope 的有效 Service Key，否则 401。有效 Service Key 跳过该函数自己的速率限制。函数用 `FunctionError` 返回约定的状态码。

定时函数对已成功的投递去重；已确认失败的投递在重新投递时可再执行。超时或领取结果不确定时不会自动并发启动第二次执行。需要外部副作用去重的业务应使用传入的 `deliveryId`，不能假定恰好执行一次。

### <a id="kv"></a>KV

只接受配置里声明的命名空间，并且需要对应 scope 的 Service Key。内部 KV 绑定不从这条路由暴露。客户端 SDK 不能调用。

### <a id="vectorize"></a>Vectorize

只接受配置里声明的索引，并且需要对应 scope 的 Service Key。本地没有 Vectorize 绑定时，路由返回带警告的占位结果，而不是静默写成空索引。

### <a id="config"></a>公开配置

`GET /api/config` 不需要身份。只有验证码配置完整且绑定了主机名时才返回 site key。配置不完整时不广告控件，避免保护路由实际上跳过验证码。

### <a id="captcha"></a>验证码

挑战参数只接受运行时列出的 action、appearance、size 和 bridge。有效且带 `auth:*:*:bypass` 的 Service Key 可以跳过验证码。

### <a id="push"></a>推送

设备注册、注销使用用户会话。发送、广播和查询令牌使用 Service Key。投递走 FCM。发送日志仅保存脱敏后的令牌摘要（`sha256:` 前缀），不保存原始设备令牌。未配置 topic 访问规则时，`subscribeTopic` 在 `release: true` 下 fail-closed 拒绝；`unsubscribeTopic` 允许已登录用户退订自己的设备。

### <a id="room"></a>房间

一个房间 ID 对应一个 actor。ID 必须通过 `isRoomId`，长度不超过 `MAX_ROOM_ID_BYTES`。访问规则和生命周期钩子的形状在 `@flarebase/shared`。

### <a id="analytics"></a>分析

`POST /api/analytics/track` 接受用户、Service Key 或匿名事件；匿名/普通用户请求时间戳被钳制到 `[now - 24h, now + 5m]` 窗口内，Service Key 请求钳制到 `[2020-01-01, now + 24h]`。查询日志和自定义事件需要 Service Key。管理端自己的分析查询走 `/admin/api`，不走这条路由。

### <a id="admin-api"></a>管理端 API

`/admin/api` 要求管理端会话或匹配域 scope 的 Service Key。它以特权身份读写业务表，不再套用行级 access 规则。

- `GET /admin/api/data/schema` 返回表结构及 `menu`、`extensions`、`i18n` 元数据。
- 表数据路由支持 `?menu=<id>` 绑定菜单项；当菜单项绑定表与请求表不一致时返回 403。
- `POST /admin/api/data/menu/:menuId/actions/:actionId` 属于高权限执行接口，要求管理端 JWT、root Service Key 或显式 `admin:data:menu:actions:execute` scope（拒绝仅含 `admin:data:tables:write` 的窄权限 key，返回 401）。
- 管理端扩展静态资源经 `/admin/extensions/*` 提供；请求可通过 `X-FlareBase-Locale` 指定本地化语言。

## 失败

跨域预检默认允许 `PUT`；显式设置 `cors.methods` 时只使用声明的列表。`Access-Control-Allow-Headers` 包含 `X-FlareBase-Locale`。未配置 `cors.origin` 时，仅在 `release !== true` 下默认放行 `localhost`/`127.0.0.1` 回环来源；`release: true` 下不隐式放行任何跨域来源。来源和身份校验不变。

拒绝访问是 403，身份无效是 401，未配置或关闭的资源是 404。函数错误使用 `FunctionError` 的状态码。邮件提供方失败是 502 `email-delivery-failed`。钩子拒绝是 403 `hook-rejected`。
