# Build with the prepared image directory as context, never the project root.
FROM docker.io/cloudflare/workerd:1.20261207.1@sha256:064406df959e772b5330b03289d03cf7efec462f243c238a57f25a41e15fd5ef

COPY --chown=0:0 worker/ /app/worker/
COPY --chown=0:0 assets/ /app/assets/

# Mount the private runtime config at /app/wrangler.json when starting the container.
USER 65532:65532
EXPOSE 8787
CMD ["--experimental", "--data-dir=/data"]
