# Build with the prepared image directory as context, never the project root.
FROM docker.io/cloudflare/workerd:1.20261217.1@sha256:21173d88ca2c990bfc90e8fa5e3d12ce9d782d6af1811f0a4e5f262adf6d622d

COPY --chown=0:0 worker/ /app/worker/
COPY --chown=0:0 assets/ /app/assets/

# Mount the private runtime config at /app/wrangler.json when starting the container.
USER 65532:65532
EXPOSE 8787
CMD ["--experimental", "--data-dir=/data"]
