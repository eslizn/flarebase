# examples/workerd-self-host

## 职责

演示业务项目如何在官方 workerd 镜像里运行已经打包的 Worker。

## 边界

这不是 FlareBase CLI 的部署目标。模板不调用 Cloudflare 部署 API，也不运行 `wrangler dev`。它面向单机、单容器和可信业务代码。D1、KV、R2、Cron 和静态资源是 workerd 的实验能力，不等同于托管 Cloudflare Workers。Vectorize、Workers AI 和 Analytics Engine 不在本模板内。

## 入口

把本目录的 `Dockerfile`、`prepare.mjs` 和 `workerd.json` 复制到业务项目的 `deploy/workerd/`。在项目根目录执行，要求 Node.js 26+、已安装的项目依赖和锁定的 Wrangler，并先构建配置引用的前端产物。

```sh
npm ci
node deploy/workerd/prepare.mjs build .workerd-image
docker build -f deploy/workerd/Dockerfile -t my-flarebase:1 .workerd-image
```

## 契约

在 `flarebase.config.ts` 设置 `release: true`。保留 `init` 生成的 root Service Key 声明（`secretSource: 'dashboard'`、`secretRef: 'SERVICE_KEY'`），不要把值写进配置。`deploy/workerd/workerd.json` 是这台自托管实例的资源，不替换项目用于 Cloudflare 的 `wrangler.toml`。模板包含主库 `DB`、内部 `KV`、默认存储 `STORAGE` 和 FlareBase 的 Durable Objects。按项目补充自定义 DO、命名 KV/R2 绑定和定时表达式，并保留日常维护的 `0 3 * * *`。

打包脚本先做本地 deploy dry-run，再取出 Worker 模块和合并后的静态资源。它不覆盖已有输出目录。镜像只复制这些模块和资源，不复制项目源码、依赖、运行时配置或 Git 凭据。Git 应忽略 `/.workerd-image/` 和运行时配置。

每个实例单独保管密钥。下面的命令只在首次创建私有凭据目录时执行。更新镜像或重建容器时复用密钥和卷。容器内 workerd 的 UID/GID 是 `65532:65532`。

```sh
private_dir="$HOME/.config/my-flarebase"
mkdir -m 700 -p "$private_dir"
(
  umask 077
  set -C
  for key in JWT_USER_SECRET JWT_ADMIN_SECRET SERVICE_KEY; do
    printf '%s=' "$key"
    openssl rand -hex 32
  done > "$private_dir/runtime.env"
)
node deploy/workerd/prepare.mjs runtime-config \
  .workerd-image "$private_dir/runtime.env" "$private_dir/wrangler.json"
sudo install -d -m 0700 /srv/my-flarebase
sudo install -o 65532 -g 65532 -m 0400 \
  "$private_dir/wrangler.json" /srv/my-flarebase/wrangler.json
docker volume create my-flarebase-data
docker run -d --name my-flarebase --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8787:8787 \
  --mount type=volume,src=my-flarebase-data,dst=/data \
  --mount type=bind,src=/srv/my-flarebase/wrangler.json,dst=/app/wrangler.json,readonly \
  my-flarebase:1
curl --fail http://127.0.0.1:8787/api/health
FLAREBASE_SERVICE_KEY="$(sed -n 's/^SERVICE_KEY=//p' "$private_dir/runtime.env")" \
  npm run flarebase -- admin bootstrap \
    --url http://127.0.0.1:8787 --email admin@example.com
```

回环端口只用于健康检查和 CLI 初始化。Release 管理端的浏览器 Cookie 登录需要 HTTPS。更新时用新镜像和更新后的只读配置重建容器，保留同一份 `/data` 卷，不要让两个容器同时打开同一个卷。资源名称和 DO 类名决定持久化身份，不要随版本改名。

不要直接暴露 8787。若通过可信反向代理提供 HTTPS，在私有 env 文件中设置 `FLAREBASE_WORKERD_PUBLIC_ORIGIN=https://app.example.com`，并在业务配置中使用对应的 `baseUrl`。代理须保留该 `Host`、只允许受信上游访问并转发 WebSocket。设定公开源后，Worker 按这个源恢复 HTTPS 语义并拒绝其他 Host，不信任客户端的转发协议头。管理员初始化和健康检查也改用该公开域名。

不要设置 `FLAREBASE_RUNTIME_MODE=cloudflare`，避免把客户端伪造的 Cloudflare 头当成受信数据。不能依赖 Cloudflare 的地理位置、边缘限流或资源管理 API。

## 失败

输出目录已存在时，`prepare.mjs build` 不覆盖它。健康检查失败时 `curl --fail` 返回非 0。升级前应在暂停写入或停止容器后备份卷，并在独立卷上复测登录、存储和重启持久化。
