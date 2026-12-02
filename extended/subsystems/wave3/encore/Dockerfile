# syntax=docker/dockerfile:1

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS builder

ARG ENCORE_VERSION=1.58.10

RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://encore.dev/install.sh | sh -s -- "${ENCORE_VERSION}" \
    && /root/.encore/bin/encore telemetry disable </dev/null

WORKDIR /src

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; else npm install --omit=dev --no-audit --no-fund; fi

COPY tsconfig.json ./
COPY scripts ./scripts
COPY tracks ./tracks

RUN set -eu \
    && mkdir -p /out/encore /out/workspace \
    && cp -a /src/node_modules /out/workspace/node_modules \
    && for track in s3-temporal s6-triggers s10-validation; do \
         mv /src/node_modules "/src/tracks/${track}/node_modules"; \
         node /src/scripts/capture-encore-build.mjs "chirper-wave3-encore:latest" "/src/tracks/${track}/infra.config.json" "/tmp/out-${track}" "/src/tracks/${track}"; \
         if [ ! -d "/out/encore/runtimes" ]; then cp -a "/tmp/out-${track}/encore/runtimes" /out/encore/runtimes; fi; \
         cp -a "/tmp/out-${track}/workspace" "/out/workspace/${track}"; \
         cp "/tmp/out-${track}/encore/meta" "/out/workspace/${track}/meta"; \
         cp "/tmp/out-${track}/encore/build-info.json" "/out/workspace/${track}/build-info.json"; \
         if [ "${track}" = "s3-temporal" ]; then \
           (cd "/src/tracks/${track}" && /root/.encore/bin/tsbundler-encore migrate.ts --outdir "/out/workspace/${track}/dist" && node /src/scripts/bundle-temporal.mjs "/src/tracks/${track}/s3/temporal/workflows.ts" "/out/workspace/${track}/dist"); \
           test -f "/out/workspace/${track}/dist/migrate.mjs"; \
           test -f "/out/workspace/${track}/dist/workflow-bundle.js"; \
         fi; \
         rm -rf "/out/workspace/${track}/node_modules"; \
         mv "/src/tracks/${track}/node_modules" /src/node_modules; \
         rm -rf "/tmp/out-${track}"; \
       done

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS runtime

COPY --from=builder /out/encore /encore
COPY --from=builder /out/workspace /workspace
COPY entrypoint.sh /usr/local/bin/wave3-encore-entrypoint.sh
RUN chmod +x /usr/local/bin/wave3-encore-entrypoint.sh \
    && for track in s3-temporal s6-triggers s10-validation; do \
         ln -s /workspace/node_modules "/workspace/${track}/node_modules"; \
       done

ENV NODE_ENV=production \
    ENCORE_RUNTIME_LIB=/encore/runtimes/js/encore-runtime.node \
    ENCORE_RUNTIME_LOG=warn \
    ENCORE_LOG=warn \
    PORT=8000 \
    WEBHOOK_SECRET=wave3-webhook-secret \
    WATCH_DIR=/tmp/wave3-watch \
    CRON_INTERVAL_MS=500 \
    INITIAL_QUOTA=10000 \
    OTEL_ENABLED=0

WORKDIR /workspace
EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/wave3-encore-entrypoint.sh"]
CMD ["serve"]
