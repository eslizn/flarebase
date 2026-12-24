# Build with the prepared image directory as context, never the project root.
FROM docker.io/cloudflare/workerd:1.20261216.1@sha256:5e95d9e36feef21d84d0d161d736941a5f319a32a1b1f9b17dc1821e41e06570

COPY --chown=0:0 worker/ /app/worker/
COPY --chown=0:0 assets/ /app/assets/

# Mount the private runtime config at /app/wrangler.json when starting the container.
USER 65532:65532
EXPOSE 8787
CMD ["--experimental", "--data-dir=/data"]
