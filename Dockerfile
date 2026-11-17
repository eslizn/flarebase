FROM node:25-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370

# workerd requires glibc, so use Debian slim instead of Alpine. Keep npm pinned
# to the audited release used by consumer runtime images. The generated
# self-host entrypoint owns Wrangler, its gateway, and schedule supervisor and
# does not need a package-manager CLI at runtime. Workerd
# uses the system trust store for outbound HTTPS, so keep the public CA bundle
# in the otherwise-minimal image.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    npm install -g npm@12.0.1 && \
    npm install -g wrangler@4.114.0

WORKDIR /app

# The Docker build expects `npm run flarebase -- docker build` to have already created a
# portable app bundle under `.flarebase/targets/docker-app`.
COPY .flarebase/targets/docker-app/ ./

# Create non-root user for security (with home directory for wrangler config)
RUN addgroup --system flarebase && adduser --system --ingroup flarebase --home /home/flarebase flarebase

# Create data directory for persistence
RUN mkdir -p /data /home/flarebase/.config && \
    chown -R flarebase:flarebase /app /data /home/flarebase

RUN { \
    echo '#!/bin/sh'; \
    echo 'set -eu'; \
    echo ''; \
    echo 'PERSIST_DIR="${PERSIST_DIR:-/data}"'; \
    echo 'HOST="${HOST:-0.0.0.0}"'; \
    echo 'PORT="${PORT:-8787}"'; \
    echo 'WRANGLER_CONFIG="${WRANGLER_CONFIG:-wrangler.toml}"'; \
    echo 'GENERATED_CONFIG_PATH="/app/.flarebase/runtime/server/src/generated-config.ts"'; \
    echo ''; \
    echo 'mkdir -p "${PERSIST_DIR}" /home/flarebase/.config'; \
    echo 'chown -R flarebase:flarebase "${PERSIST_DIR}" /home/flarebase/.config'; \
    echo ''; \
    echo 'if [ -n "${FLAREBASE_CONFIG:-}" ]; then'; \
    echo '  printf "%s\n\n%s\n" "const config = ${FLAREBASE_CONFIG};" "export default config;" > "${GENERATED_CONFIG_PATH}"'; \
    echo '  chown flarebase:flarebase "${GENERATED_CONFIG_PATH}"'; \
    echo 'fi'; \
    echo ''; \
    echo '# A .dev.vars file makes Wrangler ignore the container process environment.'; \
    echo '# Remove any bundled copy and opt in to process-env bindings so application-'; \
    echo '# specific variables are not silently dropped by the generic FlareBase image.'; \
    echo 'rm -f /app/.dev.vars'; \
    echo 'export CLOUDFLARE_INCLUDE_PROCESS_ENV="${CLOUDFLARE_INCLUDE_PROCESS_ENV:-true}"'; \
    echo '# Docker ingress is self-hosted. Never let an env file relabel client-supplied'; \
    echo '# CF-Connecting-IP as a Cloudflare-authenticated header.'; \
    echo 'export FLAREBASE_RUNTIME_MODE=self-hosted'; \
    echo ''; \
    echo 'cd /app'; \
    echo 'exec su -s /bin/sh flarebase -c '\''exec node /app/.flarebase/self-host/self-host-docker-entrypoint.mjs'\'''; \
  } > /usr/local/bin/flarebase-entrypoint.sh && chmod +x /usr/local/bin/flarebase-entrypoint.sh

# Default environment variables
ENV PORT=8787
ENV HOST=0.0.0.0
ENV PERSIST_DIR=/data
ENV WRANGLER_CONFIG=wrangler.toml
ENV CLOUDFLARE_INCLUDE_PROCESS_ENV=true
ENV FLAREBASE_RUNTIME_MODE=self-hosted

VOLUME ["/data"]

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const s=process.env.LOCAL_PROTOCOL==='https';const p=s?require('https'):require('http');const r=p.get('http'+(s?'s':'')+'://localhost:'+process.env.PORT+'/__flarebase/health',s?{rejectUnauthorized:false}:{},x=>{process.exit(x.statusCode===200?0:1)});r.on('error',()=>process.exit(1));r.setTimeout(3000,()=>process.exit(1));"

USER root

ENTRYPOINT ["/usr/local/bin/flarebase-entrypoint.sh"]
