# Build with the prepared image directory as context, never the project root.
FROM docker.io/cloudflare/workerd:1.20261203.1@sha256:dae7551ee6559f7de0a887e119fb69764b07e3f68d4fd5871d06b1a39f2927d3

COPY --chown=0:0 worker/ /app/worker/
COPY --chown=0:0 assets/ /app/assets/

# Mount the private runtime config at /app/wrangler.json when starting the container.
USER 65532:65532
EXPOSE 8787
CMD ["--experimental", "--data-dir=/data"]
