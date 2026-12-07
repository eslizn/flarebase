# 用 workerd 自托管 FlareBase 业务项目

这是一个独立的业务项目部署示例，不是 FlareBase CLI 的部署目标。它使用 [Cloudflare 官方 workerd 镜像](https://github.com/cloudflare/workerd/blob/v1.20261203.1/docker/README.md)运行已经打包的 Worker，不运行 `wrangler dev`，也不调用 Cloudflare 部署 API。模板面向单机、单容器和可信业务代码；D1、KV、R2、Cron 和静态资源是 [workerd 的实验性能力](https://workerd.dev/docs/cloudflare-compat/)，不等同于托管 Cloudflare Workers。

## 打包业务项目

把本目录的 `Dockerfile`、`prepare.mjs` 和 `workerd.json` 复制到已初始化的业务项目 `deploy/workerd/`。在项目根目录运行，要求 Node.js 22+、已安装项目依赖及其锁定的 Wrangler，并先构建配置中引用的前端产物。

- 在 `flarebase.config.ts` 设置 `release: true`。保留 `init` 生成的 root Service Key 声明（`secretSource: 'dashboard'`、`secretRef: 'SERVICE_KEY'`），不要把值写进配置。
- `deploy/workerd/workerd.json` 是自托管实例的资源配置，不替换项目用于 Cloudflare 的 `wrangler.toml`。模板包含主库 `DB`、内部 `KV`、默认存储 `STORAGE` 和 FlareBase 的 Durable Objects。按项目补充自定义 DO、命名 KV/R2 绑定及定时表达式；保留 FlareBase 日常维护的 `0 3 * * *`。Cloudflare CLI 不会为这里配置资源。
- 确保 Git 忽略 `/.workerd-image/` 以及运行时配置文件。构建时不要加载运行时密钥，也不要把未处理的项目根目录用作 Docker 构建上下文。

```sh
npm ci
node deploy/workerd/prepare.mjs build .workerd-image
docker build -f deploy/workerd/Dockerfile -t my-flarebase:1 .workerd-image
```

打包脚本先调用 FlareBase 和 Wrangler 的本地 deploy dry-run，再取出 Worker 模块与合并后的静态资源。它不会覆盖已有输出目录；重建时使用新目录或先清理上一次生成的构建产物。镜像只复制这些模块和资源，不复制项目源码目录、依赖目录、运行时配置或 Git 凭据。

## 首次启动

为每个实例生成并长期保管独立的密钥。以下命令只在**首次创建**私有凭据目录时执行一次；更新镜像或重建容器时复用密钥和卷。示例权限适用于普通 Linux Docker，容器内 workerd 的 UID/GID 为 `65532:65532`。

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
```

生成 workerd 需要的运行时配置，并以只读形式挂入容器。它包含明文密钥，不得提交、上传或放进镜像；更换时应从保管好的 env 文件重新生成。

```sh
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

上面的回环 HTTP 端口用于健康检查和 CLI 初始化。Release 管理端的浏览器 Cookie 登录需要 HTTPS，见下节。更新时用新镜像和更新后的只读配置重建容器，保留同一份 `/data` 卷；不要让两个容器同时打开同一个卷。资源名称和 DO 类名决定持久化身份，不要随版本改名。升级前应在暂停写入或停止容器后备份卷，并验证恢复。

## 对外服务的边界

- 不要直接暴露 8787。若通过可信反向代理对外提供 HTTPS，在私有 env 文件中设置 `FLAREBASE_WORKERD_PUBLIC_ORIGIN=https://app.example.com`，并在业务配置中使用对应的 `baseUrl`。代理须保留该 `Host`、只允许受信的上游访问并转发 WebSocket。Worker 依据固定的公开源恢复 HTTPS 请求语义，拒绝其他 Host，不信任客户端的转发协议头。设定公开源后，管理员首次初始化和健康检查也使用该公开域名。
- 默认不为容器设置 `FLAREBASE_RUNTIME_MODE=cloudflare`，避免把客户端伪造的 Cloudflare 头当成受信数据。不能依赖 Cloudflare 的地理位置、边缘限流或资源管理 API。
- Vectorize、Workers AI 和 Analytics Engine 等托管能力不在本模板内；不能用于 Cloudflare 资源的自动迁移、快照或多副本高可用。更改镜像版本前，在独立卷上复测登录、存储和重启持久化。
