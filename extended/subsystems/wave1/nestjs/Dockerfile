# syntax=docker/dockerfile:1

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY nest-cli.json tsconfig.json ./
COPY src ./src

RUN npm run build \
    && npm prune --omit=dev

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS runtime

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY entrypoint.sh /usr/local/bin/wave1-nestjs-entrypoint.sh
RUN chmod +x /usr/local/bin/wave1-nestjs-entrypoint.sh

ENV NODE_ENV=production \
    LOG_LEVEL=warning \
    PORT=8000 \
    DB_POOL_SIZE=25 \
    WORKER_MODE=in-process \
    WORKER_POOL_SIZE=4 \
    STREAM_MAX_BUFFER=10000 \
    QUEUE_VISIBILITY_TIMEOUT_MS=1500 \
    QUEUE_MAX_ATTEMPTS=3 \
    QUEUE_CONCURRENCY=16

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/wave1-nestjs-entrypoint.sh"]
CMD ["serve"]
