# Build with the prepared image directory as context, never the project root.
FROM docker.io/cloudflare/workerd:1.20261214.1@sha256:dd4e8f3865c868bab854bd87c7c391bd05593c2865bf95d6ff8e03944318098a

COPY --chown=0:0 worker/ /app/worker/
COPY --chown=0:0 assets/ /app/assets/

# Mount the private runtime config at /app/wrangler.json when starting the container.
USER 65532:65532
EXPOSE 8787
CMD ["--experimental", "--data-dir=/data"]
