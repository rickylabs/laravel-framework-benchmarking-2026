# syntax=docker/dockerfile:1

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS builder

ARG ENCORE_VERSION=1.58.10

RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://encore.dev/install.sh | sh -s -- "${ENCORE_VERSION}" \
    && /root/.encore/bin/encore telemetry disable </dev/null

WORKDIR /workspace

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; else npm install --omit=dev --no-audit --no-fund; fi

COPY encore.app tsconfig.json infra.config.json migrate.ts ./
COPY shared ./shared
COPY health ./health
COPY chirps ./chirps
COPY feed-bff ./feed-bff
COPY scripts ./scripts

RUN ENCORE_BIN=/root/.encore/bin/encore node /workspace/scripts/gen-client.mjs \
    && node /workspace/scripts/capture-encore-build.mjs chirper-enterprise-encore:latest /workspace/infra.config.json /out \
    && /root/.encore/bin/tsbundler-encore migrate.ts --outdir /out/workspace/dist \
    && node /workspace/scripts/bundle-temporal.mjs /out/workspace/dist \
    && cp /workspace/openapi.json /out/workspace/openapi.json

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS runtime

COPY --from=builder /out/encore /encore
COPY --from=builder /out/workspace /workspace
COPY entrypoint.sh /usr/local/bin/chirper-enterprise-encore-entrypoint.sh
RUN chmod +x /usr/local/bin/chirper-enterprise-encore-entrypoint.sh

ENV NODE_ENV=production \
    ENCORE_RUNTIME_LIB=/encore/runtimes/js/encore-runtime.node \
    ENCORE_INFRA_CONFIG_PATH=/encore/infra.config.json \
    ENCORE_RUNTIME_LOG=warn \
    ENCORE_LOG=warn \
    PORT=8000

WORKDIR /workspace
EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/chirper-enterprise-encore-entrypoint.sh"]
CMD ["serve-chirps"]
