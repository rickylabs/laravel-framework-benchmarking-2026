# syntax=docker/dockerfile:1

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY next.config.ts tsconfig.json tsconfig.migrate.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src

ENV NEXT_TELEMETRY_DISABLED=1

RUN npm run build

FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS runtime

WORKDIR /app

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY entrypoint.sh /usr/local/bin/chirper-nextjs-entrypoint.sh
RUN chmod +x /usr/local/bin/chirper-nextjs-entrypoint.sh

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    DB_MAX_CONNECTIONS=20 \
    HOSTNAME=0.0.0.0 \
    PORT=8000

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/chirper-nextjs-entrypoint.sh"]
CMD ["serve"]
