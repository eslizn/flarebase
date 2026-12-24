# @flarebase/cli

业务项目通过 `@eslizn/flarebase/tooling` 的 `run` 调用本包。源码仓库里用 `pnpm flarebase`。

## 职责

初始化业务项目，并在本地或 Cloudflare 上启动、部署和操作已经安装的运行时。

## 边界

命令作用在当前业务项目。它不读取项目根目录里未显式指定的 `.env`。自托管 workerd 不是 `deploy` 的目标。生产部署目标是 Cloudflare Workers，本地开发使用 Wrangler。

## 入口

全局选项：`--verbose`、`--quiet`、`--json`、`--non-interactive`。给另一个程序或 agent 调用时使用 `--json --non-interactive`。

命令：

- Core：`init`、`dev`、`deploy`、`destroy`、`logs`、`upgrade`
- Database：`migration`、`seed`、`typegen`
- Security：`secret`、`keys`、`admin`、`settings`
- Plugins：`plugins`、`create-plugin`、`webhook-test`
- Utilities：`describe`、`telemetry`

`seed` 和 `admin` 使用 `FLAREBASE_SERVICE_KEY`。远程命令的默认地址是 `FLAREBASE_URL`。

## 契约

`init` 写入业务项目的 `AGENTS.md` 和 `.github/copilot-instructions.md`。两份文件里的 FlareBase 段落是同一份事实，并且会在再次执行 `init` 时刷新；段落外的用户内容保留。

`init <dir> --fullstack` 只针对新建或空目录，生成 npm workspace、`apps/web` 和 `apps/api`，不自动安装、启动、迁移或覆盖已有项目。根 `npm run dev` 启动两个回环进程；未指定 env 文件时，只在 API 项目的本地状态目录生成一份持久开发密钥，生产构建和部署不读取它。显式 `npm run dev -- --env-file path` 的路径相对全栈根目录。

单独使用 CLI 的 `dev --no-frontend` 会忽略业务静态目录，只提供 API 和已安装的 `/admin`；不修改业务配置或改变 deploy 的行为。全栈根 `build` 先构建 Web，再做 dry-run 和 Wrangler 本地打包，根 `deploy` 同样先构建 Web，失败则不启动部署。业务静态目录以 API 项目为基准，模板使用 `../web/dist`。

`deploy` 和 `deploy --dry-run` 不要求 `release: true`，也不因省略或关闭它而警告。运行时仍按业务项目配置处理缺省访问规则；其他配置和凭据检查不受影响。`--dry-run` 仅预检，不发布。还没有管理员时，打开 `/admin` 在页面上创建第一个账号；`deploy` 不收集管理员邮箱或密码。

`migration create` 成功时，`--json` 的标准输出是一个 JSON 结果；其中的 `snippet` 可以直接放入表的 `migrations` 数组。`--quiet` 只输出片段。指定不存在的表会报 `migration_table_not_found`。

主 D1 的 Cloudflare 名称取业务项目 `wrangler.toml` 里 `binding = "DB"` 的 `database_name`。新项目的默认值是 Worker 名。未写该字段时才使用框架生成的项目范围名称。已记录的库名不能在原地修改。R2 继续使用业务项目写明的 `bucket_name`。KV 标题用 `config.kv` 的 `title`，Vectorize 索引用 `config.vectorize` 的 `indexName`；这两项省略时仍用生成名。限频 `namespaceId` 已由 `config.rateLimiting` 的 `binding.namespaceId` 声明。

`admin.extensions` 声明的预构建静态扩展目录会在打包时复制到 `/admin/extensions/`，校验目录位于项目根内且声明模块为常规文件，`dev` 期间也会监听其变更并触发重载。`dev`、`deploy --dry-run` 和 `deploy` 均会执行 `validateAdminConfig` 校验 `admin.menu` 与 `admin.i18n`。

Node.js 低于包要求的版本时，命令以 `unsupported_node_version` 停止。

## 失败

`--json` 或结构化错误时，失败打印机器可读的 code、message 和 hint，进程以非 0 退出。Commander 的用法错误返回它自己的退出码。其余异常继续抛出。
