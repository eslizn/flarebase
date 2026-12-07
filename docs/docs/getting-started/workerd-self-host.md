---
sidebar_position: 4
title: Self-host with workerd
---

# Self-host with workerd

Run a FlareBase **business project** on one machine using the pinned [official workerd container image](https://github.com/cloudflare/workerd/blob/v1.20261203.1/docker/README.md). This is a standalone deployment, not a FlareBase CLI deployment target and not `wrangler dev` in Docker. No Cloudflare account or API token is needed for the basic self-hosted path.

:::caution Experimental single-instance deployment
D1, KV, R2, static assets, and Cron Triggers are experimental in standalone workerd. Cloudflare-managed services such as Vectorize, Workers AI, and Analytics Engine are not supplied by this template. Use [Cloudflare Workers](./deployment.md#cloudflare-workers) for a managed deployment or when your app needs those services. See [workerd's compatibility table](https://workerd.dev/docs/cloudflare-compat/).
:::

## Build the image

Copy `Dockerfile`, `prepare.mjs`, and `workerd.json` from the [repository template](https://github.com/eslizn/flarebase/tree/master/examples/workerd-self-host) to `deploy/workerd/` in an initialized business project. From its root:

1. Use Node.js 26+ and the Wrangler version pinned by the project. Build any frontend assets referenced in `flarebase.config.ts`.
2. Set `release: true` and keep the root Service Key declaration from `init`, which references the runtime secret `SERVICE_KEY`. Do not embed secret values.
3. Review `deploy/workerd/workerd.json`. It supplies the framework's `DB`, `KV`, `STORAGE`, and Durable Object bindings. Add your own named bindings, DO classes, and application cron expressions. Keep the system maintenance cron (`0 3 * * *`). The template does not provision Cloudflare resources or import their data.

```bash
npm ci
node deploy/workerd/prepare.mjs build .workerd-image
docker build -f deploy/workerd/Dockerfile -t my-flarebase:1 .workerd-image
```

Only use the generated directory as Docker context. The script runs local FlareBase and Wrangler dry runs and stages compiled Worker modules and merged static assets. It does not publish. Keep `.workerd-image/` and private files out of Git. Runtime credentials are not needed for the build.

## Mount secrets and persistent state

Create a private env file outside the build context. Supply independent, randomly generated values (at least 32 characters each) for `JWT_USER_SECRET`, `JWT_ADMIN_SECRET`, and `SERVICE_KEY`, plus any application-specific runtime values. Keep these values stable across upgrades. A self-hosted instance must not reuse a cloud or development instance's credentials.

Generate a fresh runtime config and mount it read-only. The following commands assume standard Linux Docker and workerd's image UID/GID `65532:65532`:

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

The rendered config contains plaintext secrets; do not commit it or copy it into an image. During upgrades, generate the config from the new image context but keep the existing named volume, runtime secrets, resource IDs, and DO class names. Stop the old container before starting the next one on the same volume. Take backups while writes are stopped and test recovery separately. Miniflare's local state and Cloudflare resources are separate; copying either into this volume is not a supported migration.

## Serve HTTPS

Keep port 8787 private. For browser access to `/admin`, use a trusted HTTPS reverse proxy that preserves the public `Host` and forwards WebSockets. Set `FLAREBASE_WORKERD_PUBLIC_ORIGIN=https://app.example.com` in the runtime env file, set the same `baseUrl` in `flarebase.config.ts`, and rebuild and render a new runtime config. The entrypoint restores the configured HTTPS origin for cookie authentication and rejects other hostnames without trusting client-supplied forwarding headers. Once the public origin is enabled, use that domain for CLI bootstrap and health checks as well.

Do not mark standalone traffic as Cloudflare ingress. `flarebase deploy`, `destroy`, `logs`, and Worker secret-management commands are for managed Cloudflare resources, not this container; use the Docker host to operate it.
