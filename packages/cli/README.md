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

`dev` 在 `release` 不是 `true` 时，缺省访问规则在本地放行。`deploy` 在 `release` 未开启时给出配置警告。`--dry-run` 预检 Worker，不发布。

Node.js 低于包要求的版本时，命令以 `unsupported_node_version` 停止。

## 失败

`--json` 或结构化错误时，失败打印机器可读的 code、message 和 hint，进程以非 0 退出。Commander 的用法错误返回它自己的退出码。其余异常继续抛出。
