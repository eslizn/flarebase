# D1 与 DO 一等表共存：技术设计

状态：已确认。范围见 [需求](./requirements.md)，执行顺序见 [实施清单](./tasks.md)。

## 配置与表身份

```ts
database: {
  tables: {
    orders: { schema: { status: { type: 'string' } } },
    task_queue: { storage: 'do', schema: { state: { type: 'string' } } },
  },
}
```

- 应用表和插件表继续共用扁平目录；`storage` 接受 `d1`（默认）或 `do`，在配置加载时校验。目录与管理端 schema 返回存储类型。HTTP 路径、`client.table(name)`、`admin.table(name)`、Service Key 表权限和 Live 频道不变。
- 每个部署只有一个框架托管的 SQLite DO 类和绑定。按规范化表名生成固定对象名；同一表始终访问同一个对象，不同表使用不同对象。首版不支持 DO 表改名：管理端须主动说明，CLI 须拒绝会改变存储身份的改名或后端切换，不能创建空表后继续。D1 表现有改名行为保持不变。

## 运行时与 SQL

- 表处理器、内部函数／插件／Room 入口、管理端记录操作和导入，都通过同一表路由选择 `DatabasePort`。主 D1 适配器只得到 D1 表目录，不能在 D1 中初始化 DO 表；认证和控制库不接入该路由。可信 hooks 中显式访问另一张表时，按目标表重新选后端。
- Worker 继续执行现有鉴权、Rules、入参验证和 hooks。DO 只接受框架绑定发出的结构化存储操作：在对象内再次校验表配置、对象身份和操作，不接收任意 SQL 或客户端提供的对象名。绑定不可用或对象拒绝时明确失败，不回退到 D1。分页游标跟随表的后端；数据库错误映射到现有响应契约。
- DO 内复用无平台依赖的 SQLite SQL 生成和 schema 规则，不伪造 D1 API。批写、批量 upsert 和管理端导入在单次 DO 调用中通过 `transactionSync()` 提交；更新或删除在同一事务内核对授权时读取的记录快照，冲突整批回滚。只在提交成功后调用 after hooks、触发数据库触发器并发送 Live 通知（现有提交后语义，不增加恰好一次保证）。[Cloudflare SQLite 存储 API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- DO 支持普通索引、唯一约束和本表 FTS5 搜索。物理外键只允许指向同一库内的表（D1 到 D1、DO 自引用）。现有基于外键声明的 `expand` 不新增跨库用法；受信任的 `searchRelated` 首版仅支持原有 D1 图。配置和请求必须明确拒绝不支持的用法。

## Schema 与部署

- 每个 DO 存自己的 schema 元数据，首次有效访问时初始化；升级事务内按顺序执行 migration、索引变更和元数据更新。失败后数据、DDL 和版本均保持原状，修正配置后可重试。D1 的升级流程独立，DO 初始化失败不阻断 D1 表。
- Schema lock 记录表的存储类型。兼容读取现有 v3 文件（视为全 D1）；仅 D1 项目保留现有格式，新混合部署写入带存储类型的新格式。已有表切换后端即使增加 SQL migration 也拒绝；验证失败和 dry-run 不覆盖锁文件。
- 本地开发、打包、Docker 和 Cloudflare 部署共用托管绑定生成逻辑，保留自定义 DO 与现有 D1。Cloudflare 通过独立的追加式类迁移注册新类，不改写已应用的迁移标签。部署记录保存已发布迁移顺序；首发后新增的用户迁移排在已发布前缀之后，失败重试沿用同一注册意图。不能确认顺序或发现保留名冲突时停止，而不是覆盖绑定。移除表配置不自动删除对象存储。

## 验证

| 需求 | 验收测试 |
|---|---|
| 混合读写与隔离 | 同一 Worker 用正式 API 和 SDK 操作一张 D1、两张 DO 表；三处写入相同记录 ID，核对数据隔离以及 DO 表未落入 D1。 |
| 一等表能力 | 两类表复用 Rules、Service Key、字段校验、分页、筛选和管理端记录操作；DO 验证索引、FTS，以及跨后端的可信 hook 读取。 |
| 原子性与通知 | 唯一约束和授权快照冲突各触发一次整批回滚，失败写入不发 Live、不触发提交后回调；成功写入按现有表频道推送。 |
| 升级与持久化 | 验证 DO 迁移失败后原数据、DDL 和版本不变；修正后重试；混合部署复用持久化资源重启后数据仍在；校验已有 D1 项目的 schema lock 与部署行为。 |
| 发布工具 | 覆盖新部署、D1 项目升级到混合、重部署、失败续跑和后续新增自定义 DO 迁移；至少跑通 Miniflare 与 Docker 实际运行，Cloudflare 发布配置通过 dry-run。 |

设计阶段已用项目安装的 Miniflare 4.20250906.0 做平台探针：同一 Worker 的 D1 和两个按名称寻址的 SQLite DO 可分别存取同 ID 数据，FTS5 trigram 和约束失败时的事务回滚正常。该探针不代表 FlareBase 表链路或 Docker 已通过验收。
