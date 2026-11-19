---
sidebar_position: 4
---

# Self-Hosting Guide

Self-host FlareBase using the protected Docker or pack launcher. `flarebase dev`
and the server package's `dev:raw` command are local-development tools, not
production self-host launchers.

## Why Self-Hosting is Still Fast

FlareBase runs on [workerd](https://github.com/cloudflare/workerd), an open-source JavaScript runtime built on the V8 engine. The default Docker image pins Wrangler 3.114.17, which embeds Miniflare 3.20250718.3 and workerd. Node.js runs the container launcher and public gateway. Miniflare runs the Worker and its local Durable Objects.

|                    | Traditional BaaS         | FlareBase (Self-Hosted)           |
| ------------------ | ------------------------ | -------------------------------- |
| **DB Access**      | Network round-trip (ms)  | In-process SQLite (μs)           |
| **JS Performance** | Node.js (V8)             | workerd (V8) — same engine       |
| **Cold Start**     | Container boot (seconds) | Always running (0ms)             |
| **WebSocket**      | Per-connection memory    | Hibernation API — $0 idle memory |

SQLite runs in the same thread as the application, so single-query latency is significantly lower than BaaS platforms using network databases. Self-hosting doesn't come with a performance penalty — it can even be faster due to zero network hops.

## Deployment Methods

|                   | **Cloud Edge**                                | **Docker**                         | **Pack artifact**                         |
| ----------------- | --------------------------------------------- | ---------------------------------- | ----------------------------------------- |
| **Command**       | `npm run flarebase -- deploy`                         | `npm run flarebase -- docker run`          | `npm run flarebase -- pack --format portable`     |
| **Requires**      | Cloudflare account                            | Docker                             | Target-platform host                      |
| **Pros**          | Global edge, auto-scale, no server management | Single container, data sovereignty | Protected launcher without a container    |
| **Cons**          | Cloud account required                        | Docker required                    | Build separately for each target platform |
| **Cost**          | ~$5/mo                                        | VPS only (~$5/mo)                  | VPS only                                  |
| **Data Location** | Edge data centers                             | Local server                       | Local server                              |

---

## 1. Running with Docker

### Quick Start

```bash
# Build image
npm run flarebase -- docker build

# Run container (background) — auto-generates .env.release with JWT secrets
npm run flarebase -- docker run -d

```

For a project with an existing Dockerfile, update its Wrangler install to
`npm install -g --ignore-scripts wrangler@3.114.17` before rebuilding.

On first run, `npm run flarebase -- docker run` automatically creates `.env.release` with secure random `JWT_USER_SECRET` and `JWT_ADMIN_SECRET` values. See the [Environment Variables](#environment-variables) section below for details.

If your project defines `frontend.directory` in `flarebase.config.ts`, `npm run flarebase -- docker build` also copies that prebuilt static bundle into the container image and serves it on the same origin as the API. Build the frontend before you run the Docker build so the bundle exists on disk.

For extra files referenced by the project Dockerfile, such as an entrypoint or
health-check script, put them in a project-level `docker-context/` directory.
FlareBase copies those files into its synthetic build context. The generated
`Dockerfile`, `.dockerignore`, and `.flarebase/` bundle are reserved and cannot be
overridden from that directory.

If you provide a custom Dockerfile, its final stage must still execute the
generated protected entrypoint. The CLI rejects shell-form or shadowed final
commands, verifies the built image's effective JSON `Entrypoint`/`Cmd`, and
checks that the referenced bundle files exist inside the image. Bypassing
`.flarebase/self-host/self-host-docker-entrypoint.mjs` is not a supported
production configuration.

### Docker Compose

Copy the [Compose example](https://github.com/eslizn/flarebase/blob/master/examples/docker-compose/compose.yaml) to `compose.yaml` in your initialized FlareBase project. Create `.env.release` there with `JWT_USER_SECRET`, `JWT_ADMIN_SECRET`, and `SERVICE_KEY`. Compose runs the local image built by the project command and uses its built-in health check. The example keeps its data in a named volume and binds the published port to loopback by default.

```bash
npm run docker:build
docker compose up -d --wait
npm run flarebase -- admin bootstrap --url http://127.0.0.1:8787 --email admin@example.com
```

Set `FLAREBASE_SERVICE_KEY` in the current shell to the service key from `.env.release` before running `admin bootstrap`. The command prompts for the first administrator's password. To use a custom image tag, run `npm run docker:build -- --tag <image:tag>` and set `FLAREBASE_IMAGE` for Compose. Set `FLAREBASE_PORT` to choose a different host port.

### Environment Variables

Set the container environment through `.env.release`. The Cloudflare deploy command also reads this file to configure Worker secrets.

```bash
# .env.release
JWT_USER_SECRET=your-secure-jwt-secret
SERVICE_KEY=your-service-key
JWT_ADMIN_SECRET=your-admin-jwt-secret
```

```bash
docker run --env-file .env.release -p 127.0.0.1:8787:8787 -v flarebase-data:/data flarebase:latest
```

That `SERVICE_KEY` is the same credential consumed by all Admin SDKs.
The container passes environment variables to the Wrangler v3 API as Worker
bindings. Custom application variables are available to functions and runtime
config. The entrypoint removes any bundled `.dev.vars` file.

:::tip
For local Docker development, use `.env.development` instead:

```bash
docker run --env-file .env.development -p 8787:8787 -v flarebase-data:/data flarebase
```

:::

### Gateway Resource Bounds

Generated Docker and pack launchers put the public gateway in front of the
loopback Wrangler process. The defaults are finite and can only be replaced by
validated integer environment variables; an invalid value stops startup before
the public port opens.

| Variable | Default | Allowed range |
| --- | ---: | ---: |
| `FLAREBASE_GATEWAY_MAX_CONNECTIONS` | 512 | 1–65,535 |
| `FLAREBASE_GATEWAY_MAX_REQUEST_BODY_BYTES` | 5 GiB | 1 byte–5 GiB |
| `FLAREBASE_GATEWAY_HEADERS_TIMEOUT_MS` | 15 seconds | 1–300,000 ms |
| `FLAREBASE_GATEWAY_REQUEST_TIMEOUT_MS` | 15 minutes | 1–86,400,000 ms |
| `FLAREBASE_GATEWAY_IDLE_TIMEOUT_MS` | 30 seconds | 1–3,600,000 ms |
| `FLAREBASE_GATEWAY_KEEP_ALIVE_TIMEOUT_MS` | 5 seconds | 1–300,000 ms |
| `FLAREBASE_GATEWAY_UPSTREAM_TIMEOUT_MS` | 5 minutes | 1–3,600,000 ms |
| `FLAREBASE_GATEWAY_EVENT_COALESCE_WINDOW_MS` | 5 seconds | 1–60,000 ms |
| `FLAREBASE_GATEWAY_MIN_FREE_BYTES` | 512 MiB | Nonnegative safe integer bytes |
| `FLAREBASE_GATEWAY_RECOVERY_FREE_BYTES` | minimum + 128 MiB | Safe integer bytes greater than the minimum |

The request limit is counted while streaming and rejects a declared or chunked
request before any byte beyond the cap reaches Wrangler. Five GiB preserves the
public maximum multipart-part contract; the standard JavaScript SDK uses 5 MiB
parts. Established WebSocket connections are exempt from HTTP idle and upstream
timeouts, while the connection admission cap still bounds the listening socket.

Gateway-generated warnings and errors contain only controlled event metadata,
such as the event class, reason, status, count, and a sanitized error code. They
never include a request URL, query, headers, body, credentials, or client
identity. The first event in a class is written immediately; repeats within the
collection window are summarized by the next event or during shutdown.

The gateway samples the persistence filesystem at a shared 250 ms cadence. It
stops admitting new HTTP, HEAD, and WebSocket work with `507 Insufficient
Storage` before free space crosses the configured reserve, reports blocked
health, and resumes only after the recovery watermark is reached. Existing
admitted work drains normally. A filesystem probe failure stays closed with a
retryable `503`; neither response exposes filesystem paths or request data.
These values reserve operating headroom only and do not impose an application
storage quota.

### Data Persistence

All data is stored in the `/data` volume:

| Data                      | Path           | Description                                                              |
| ------------------------- | -------------- | ------------------------------------------------------------------------ |
| DO SQLite                 | `/data/v3/do/` | Database/room state plus key-sharded atomic OAuth callback state         |
| D1 Auth (`AUTH_DB`)       | `/data/v3/d1/` | Auth control plane (users, sessions, OAuth, MFA, admin data)             |
| D1 Control (`CONTROL_DB`) | `/data/v3/d1/` | Internal operational metadata (plugin versions, cleanup/backup metadata) |
| R2 Files                  | `/data/v3/r2/` | Uploaded files                                                           |
| KV Data                   | `/data/v3/kv/` | Ephemeral caches and best-effort legacy OAuth migration mirror           |

`AUTH_DB` and `CONTROL_DB` are separate internal D1 databases that share the same persisted base directory. Keeping plugin/control-plane metadata in `CONTROL_DB` avoids mixing operational state into the auth hot path.

---

## 2. Packed Host Execution

Build a protected directory or portable artifact for the target host:

```bash
# In a project that has installed and initialized FlareBase from Git

# Directory artifact (requires Node.js on the target host)
npm run flarebase -- pack --format dir --output ./dist/my-app
node ./dist/my-app/launcher.mjs

# Or a target-platform artifact with an embedded runtime
npm run flarebase -- pack --format portable --output ./dist/my-app
```

The generated launcher verifies one immutable app generation, starts Wrangler
only on loopback, authenticates the exact runtime generation and schedule
digest, validates durable schedule state, completes the first supervisor pass,
and opens the public gateway last. It owns the complete child process group and
removes temporary runtime-secret files on normal startup failure or shutdown.
It uses the same gateway resource variables and metadata-only operational
events described above.

Schedule state is a rebuildable launcher cursor; the runtime's separate durable
delivery keys remain the execution authority. If a regular state file is
truncated, oversized, or belongs to an incompatible schema, the launcher moves
its exact bytes to one fixed `.corrupt` sibling, logs that path, and regenerates
state from the signed manifest. A later incident replaces that one sidecar, so
quarantine history cannot grow without bound. Permission failures, non-regular
paths, and a sidecar that cannot be replaced still fail startup closed.

Do not replace the launcher with raw `wrangler dev`. Raw Wrangler, `flarebase
dev`, and `dev:raw` omit production gateway admission, durable managed-schedule
supervision, and bounded process-group shutdown. They remain useful for local
development and dedicated tests only.

If `frontend` is configured, the local runtime can also serve that prebuilt bundle.

For `mountPath`, `spaFallback`, and route behavior, see [Static Frontend Guide](/docs/getting-started/static-frontend).

### Process Management

```bash
# Install PM2
npm install -g pm2

# Start the generated launcher
pm2 start ./dist/my-app/launcher.mjs --interpreter node --name flarebase

# Configure auto-restart
pm2 startup
pm2 save
```

---

## 3. HTTPS Reverse Proxy

Use HTTPS in production. The generated gateway supports Caddy, Nginx,
Traefik, and Fly Proxy for TLS termination.

:::danger Security: Name Every Trusted Proxy Peer
FlareBase uses a verified user ID for ordinary authenticated API limits, and the
client IP address for anonymous/auth/custom-Bearer limits, brute-force
protection, and service-key network constraints. In the default `cidr` mode,
set `FLAREBASE_TRUSTED_PROXY_CIDRS` to the actual proxy hop addresses or narrow
CIDRs. An unlisted socket peer is treated as the client. For a listed peer,
the gateway reads `X-Forwarded-For` from right to left and stops at the first
unlisted address. Every listed hop must append its observed peer or replace
the header with that peer's address.

Configure the proxy chain to set or sanitize single-valued
`X-Forwarded-Proto` and `X-Forwarded-Host`. If omitted, FlareBase uses the
gateway's connection protocol and the request's `Host`, respectively. The
gateway sends one normalized value for each field with its internal proof.
:::

Pass the trust list as an environment variable to the container or pack launcher.

```bash title=".env.release"
# Example for a proxy connecting over loopback. Use the addresses seen by the gateway.
FLAREBASE_TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128
```

For direct TLS at the generated gateway, set `LOCAL_PROTOCOL=https` together
with both `HTTPS_CERT_PATH` and `HTTPS_KEY_PATH`. The production launcher does
not generate or silently fall back to a self-signed certificate.

### Caddy (Recommended — Auto HTTPS)

```bash
# Install Caddy
sudo apt install -y caddy
```

Caddyfile configuration:

```
your-domain.com {
    reverse_proxy localhost:8787
}
```

```bash
sudo systemctl reload caddy
```

Caddy provisions HTTPS and supplies the forwarding headers by default.
Add the address FlareBase sees for Caddy to `FLAREBASE_TRUSTED_PROXY_CIDRS`.

### Nginx + Let's Encrypt

```bash
# Install Nginx + Certbot
sudo apt install -y nginx certbot python3-certbot-nginx
```

Nginx configuration (`/etc/nginx/sites-available/flarebase`):

```nginx
server {
    server_name your-domain.com;

    location / {
        proxy_pass http://localhost:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

```bash
# Enable site + SSL
sudo ln -s /etc/nginx/sites-available/flarebase /etc/nginx/sites-enabled/
sudo certbot --nginx -d your-domain.com
sudo systemctl reload nginx
```

:::warning
The `Upgrade` header configuration is required for WebSocket support.
:::

### Traefik

Point the Traefik service at the FlareBase gateway and add Traefik's peer
address to `FLAREBASE_TRUSTED_PROXY_CIDRS`. When another proxy sits in front of
Traefik, set the entry point's `forwardedHeaders.trustedIPs` to those upstream
proxy addresses and list the corresponding hops in FlareBase.
[Traefik forwarded headers](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#forwarded-headers)

### Fly.io

Use Fly Proxy's HTTP service with its public HTTPS termination. Bind the
gateway to IPv4 only and expose that port exclusively through the HTTP
service. Fly's private Machine network uses IPv6, so the IPv4 listener
accepts ingress through Fly Proxy. Keep `FLAREBASE_TRUSTED_PROXY_CIDRS`
unset in this mode.
[Fly ingress guidance](https://community.fly.io/t/security-guidance-verifying-fly-proxy-socket-peers-and-forwarded-headers/28891)

```toml title="fly.toml"
[env]
  HOST = "0.0.0.0"
  FLAREBASE_PROXY_MODE = "fly"

[http_service]
  internal_port = 8787
  force_https = true

  [[http_service.checks]]
    method = "GET"
    path = "/__flarebase/health"
```

The gateway uses Fly's `Fly-Client-IP` and `Fly-Forwarded-Proto` together with
the request's `Host`. Its health endpoint works with Fly's direct probes.
For SQLite, mount a Fly Volume at `/data` and run a single Machine.
[Fly scheme header](https://community.fly.io/t/are-both-sides-of-reverse-proxy-configured-to-handle-x-forwarded-headers/18314)

---

## 4. Backups

FlareBase provides two backup methods:

| Method                  | Use Case                                                           | Speed    |
| ----------------------- | ------------------------------------------------------------------ | -------- |
| **Volume/data copy**    | Restore within the same environment (Docker→Docker, pack→pack) | Fast     |
| **CLI Portable Backup** | Cross-environment migration (Edge↔Docker↔pack)                | Moderate |

### 4.1 Volume Backup (Same Environment)

The fastest method is to stop the launcher and copy its Docker volume or pack
data directory as one coherent unit.

#### Docker Volume Backup

```bash
# Backup volume (tar archive)
docker run --rm -v flarebase-data:/data -v $(pwd):/backup \
  alpine tar czf /backup/flarebase-backup-$(date +%Y%m%d).tar.gz /data

# Restore volume
docker run --rm -v flarebase-data:/data -v $(pwd):/backup \
  alpine tar xzf /backup/flarebase-backup-20260213.tar.gz -C /
```

#### Pack Launcher Data Backup

```bash
# Launch with an explicit, easy-to-back-up data root
node ./dist/my-app/launcher.mjs --data-dir ./flarebase-data

# After stopping the launcher, back up that complete directory
tar czf flarebase-backup-$(date +%Y%m%d).tar.gz flarebase-data/

# Restore
tar xzf flarebase-backup-20260213.tar.gz
```

:::warning
Filesystem copies only work within the same runtime/storage environment. For
cross-environment migration (for example Docker→Edge or pack→Docker), use the
CLI portable backup below.
:::

### 4.2 CLI Portable Backup (Cross-Environment)

```bash
# DB only (default, fast)
npm run flarebase -- backup create --url <URL> --service-key <KEY>

# DB + secrets (for environment migration — preserves existing JWTs)
npm run flarebase -- backup create --include-secrets

# DB + R2 files (large, slow)
npm run flarebase -- backup create --include-storage

# Full backup (complete migration)
npm run flarebase -- backup create --include-secrets --include-storage

# Backup from Edge environment (enumerates DOs via CF API)
npm run flarebase -- backup create --account-id <CF_ACCOUNT_ID> --api-token <CF_API_TOKEN>
```

Restore:

```bash
# Restore (Wipe & Restore — replaces all existing data)
npm run flarebase -- backup restore --from backup.json --url <target-URL> --service-key <KEY>

# Restore to Edge target
npm run flarebase -- backup restore --from backup.json --account-id <ID> --api-token <TOKEN>
```

:::warning
When using `--include-secrets`, the backup file contains sensitive information. File permissions are automatically set to 600.
:::

### 4.3 Automated Backup (Cron)

```bash
# Daily backup at 3 AM (Docker Volume)
echo "0 3 * * * docker run --rm -v flarebase-data:/data -v /backups:/backup alpine tar czf /backup/flarebase-\$(date +\\%Y\\%m\\%d).tar.gz /data" | crontab -
```

---

## 5. Monitoring

### Health Check

```bash
curl http://localhost:8787/__flarebase/health
# → {"schemaVersion":1,"outcome":"ok","product":"proxy-ready","scheduler":{...}}

# Check the FlareBase application runtime separately.
curl http://localhost:8787/api/health
# → {"status":"ok","version":"0.5.0"}
```

The endpoint returns `200` for structurally ready `ready`, `running`, or
`degraded` scheduler states, and `503` with `outcome: "blocked"` before
admission, after a structural failure, or during shutdown. A degraded item
remains visible in the scheduler payload without hiding the healthy product
surface. Use a real application route as a separate functional check.

### Docker Logs

```bash
# Real-time logs
docker logs -f flarebase

# Last 100 lines
docker logs --tail 100 flarebase
```

### Admin Dashboard

The Admin Dashboard is built into self-hosted deployments:

```
http://your-domain.com/admin
```

Production-style self-hosted deployments do not expose a public first-admin form. Bootstrap the first admin from your project directory instead:

```bash
npm run flarebase -- admin bootstrap --url http://localhost:8787 --service-key <service-key>
```

`npm run flarebase -- docker run` guides you through this automatically for first-time setups. If you lose an admin password later, recover it with `npm run flarebase -- admin reset-password` using the same root Service Key. Admin recovery is CLI-based rather than email-based.

---

## 6. Troubleshooting

| Problem                       | Solution                                         |
| ----------------------------- | ------------------------------------------------ |
| Port conflict                 | Use `--port` to specify a different port         |
| Data loss                     | Verify volume mount: `-v flarebase-data:/data`    |
| WebSocket disconnects         | Check reverse proxy Upgrade header configuration |
| Container not auto-restarting | Verify `--restart unless-stopped` flag           |
| Out of memory                 | Set memory limit with `--memory 512m`            |
