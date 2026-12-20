# Standalone private Runner, not the A.I.O.N. Netlify app.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global netlify-cli@27.17.0
WORKDIR /app
COPY --chown=node:node worker.mjs /app/worker.mjs
RUN mkdir -p /data && chown node:node /data
USER node
ENV AION_WORKER_HOST=0.0.0.0 \
    AION_WORKER_DATA_DIR=/data/runner-journal \
    AION_WORKER_CLONE_DIR=/tmp/aion-runner-evidence \
    AION_WORKER_BOOTSTRAP_CLONE=1 \
    AION_WORKER_REQUIRE_DATA_MOUNT=1
EXPOSE 8791
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s CMD node -e "fetch('http://127.0.0.1:'+(process.env.AION_WORKER_PORT||process.env.PORT||8791)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node","/app/worker.mjs"]
