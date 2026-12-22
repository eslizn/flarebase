# Build with the prepared image directory as context, never the project root.
FROM docker.io/cloudflare/workerd:1.20261211.1@sha256:4274513ab9db6c75a235b00f535a50b12297053ef2952fd6d313ee161b4cde73

COPY --chown=0:0 worker/ /app/worker/
COPY --chown=0:0 assets/ /app/assets/

# Mount the private runtime config at /app/wrangler.json when starting the container.
USER 65532:65532
EXPOSE 8787
CMD ["--experimental", "--data-dir=/data"]
