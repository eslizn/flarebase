---
sidebar_position: 4
title: 用 workerd 自托管
---

# 用 workerd 自托管

在一台机器上用固定的 [官方 workerd 容器镜像](https://github.com/cloudflare/workerd/blob/v1.20261203.1/docker/README.md) 运行 FlareBase **业务项目**。这是独立部署，不是 FlareBase CLI 的部署目标，也不是 Docker 里的 `wrangler dev`。基本的自托管路径不需要 Cloudflare 账户或 API 令牌。

:::caution 实验性的单机部署
独立 workerd 中的 D1、KV、R2、静态资源和 Cron Triggers 仍是实验性的。这个模板不提供 Vectorize、Workers AI 和 Analytics Engine 等 Cloudflare 托管服务。需要托管部署或这些服务时，使用 [Cloudflare Workers](./deployment.md#cloudflare-workers)。参见 [workerd 兼容表](https://workerd.dev/docs/cloudflare-compat/)。
:::

## 构建镜像

把 [仓库模板](https://github.com/eslizn/flarebase/tree/master/examples/workerd-self-host) 中的 `Dockerfile`、`prepare.mjs` 和 `workerd.json` 复制到已初始化业务项目的 `deploy/workerd/`。在项目根目录：

1. 使用 Node.js 26+ 和项目固定的 Wrangler 版本。构建 `flarebase.config.ts` 引用的前端资源。
2. 设置 `release: true`，并保留 `init` 生成的根 Service Key 声明，它引用运行时密钥 `SERVICE_KEY`。不要把密钥值写进配置。
3. 检查 `deploy/workerd/workerd.json`。它提供框架的 `DB`、`KV`、`STORAGE` 和 Durable Object 绑定。按需加入自己的命名绑定、DO 类和应用 cron 表达式。保留系统维护 cron（`0 3 * * *`）。模板不会开通 Cloudflare 资源，也不会导入它们的数据。

```bash
npm ci
node deploy/workerd/prepare.mjs build .workerd-image
docker build -f deploy/workerd/Dockerfile -t my-flarebase:1 .workerd-image
```

只把生成的目录当作 Docker 构建上下文。脚本会在本地跑 FlareBase 和 Wrangler 的 dry run，并暂存编译后的 Worker 模块和合并后的静态资源。它不会发布。不要把 `.workerd-image/` 和私有文件提交到 Git。构建不需要运行时凭据。

## 挂载密钥和持久状态

在构建上下文之外创建私有环境文件。为 `JWT_USER_SECRET`、`JWT_ADMIN_SECRET` 和 `SERVICE_KEY` 提供各自随机生成的值（每个至少 32 个字符），再加上应用自己的运行时值。升级时保持这些值不变。自托管实例不得复用云上或开发实例的凭据。

生成新的运行时配置，并以只读方式挂载。下面的命令假设标准 Linux Docker，以及 workerd 镜像的 UID/GID `65532:65532`：

```bash
node deploy/workerd/prepare.mjs runtime-config \
  .workerd-image "$HOME/.config/my-flarebase/runtime.env" "$HOME/.config/my-flarebase/wrangler.json"
sudo install -d -m 0700 /srv/my-flarebase
sudo install -o 65532 -g 65532 -m 0400 \
  "$HOME/.config/my-flarebase/wrangler.json" /srv/my-flarebase/wrangler.json

docker volume create my-flarebase-data
docker run -d --name my-flarebase --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8787:8787 \
  --mount type=volume,src=my-flarebase-data,dst=/data \
  --mount type=bind,src=/srv/my-flarebase/wrangler.json,dst=/app/wrangler.json,readonly \
  my-flarebase:1

curl --fail http://127.0.0.1:8787/api/health
# Set FLAREBASE_SERVICE_KEY in your shell from the private SERVICE_KEY value.
npm run flarebase -- admin bootstrap \
  --url http://127.0.0.1:8787 --email admin@example.com
```

生成的配置含有明文密钥；不要提交它，也不要把它复制进镜像。升级时用新的镜像上下文生成配置，但保留现有命名卷、运行时密钥、资源 ID 和 DO 类名。在同一卷上启动下一个容器之前，先停掉旧容器。在写入停止时做备份，并单独测试恢复。Miniflare 的本地状态和 Cloudflare 资源是分开的；把其中任何一份拷进这个卷都不是受支持的迁移。

## 提供 HTTPS

保持 8787 端口只在内网可达。浏览器访问 `/admin` 时，使用受信任的 HTTPS 反向代理，保留公开的 `Host` 并转发 WebSocket。在运行时环境文件中设置 `FLAREBASE_WORKERD_PUBLIC_ORIGIN=https://app.example.com`，在 `flarebase.config.ts` 中设置相同的 `baseUrl`，然后重新构建并生成运行时配置。入口会恢复配置的 HTTPS 源站，用于 Cookie 认证，并拒绝其他主机名，且不信任客户端提供的转发头。启用公开源站后，CLI 引导和健康检查也使用这个域名。

不要把独立流量标成 Cloudflare 入站。`flarebase deploy`、`destroy`、`logs` 和 Worker 密钥管理命令针对的是托管的 Cloudflare 资源，不是这个容器；用 Docker 主机来运维它。
