FROM denoland/deno:2.9.8 AS builder

WORKDIR /app

ENV DENO_DIR=/deno-dir \
    DENO_NO_PROMPT=1

COPY extended/enterprise/netscript/deno.json ./deno.json
COPY extended/enterprise/netscript/prisma.config.ts ./prisma.config.ts
COPY extended/enterprise/netscript/prisma/schema.prisma ./prisma/schema.prisma
COPY extended/enterprise/netscript/scripts ./scripts
COPY extended/enterprise/netscript/src ./src

RUN POSTGRES_URI="postgresql://postgres:postgres@127.0.0.1:5432/chirper" \
    deno run -A --allow-scripts=npm:prisma,npm:@prisma/engines --minimum-dependency-age=0 npm:prisma@^7.10.1 generate --generator client --config prisma.config.ts && \
    deno run -A scripts/patch-prisma-client.ts && \
    deno run -A scripts/build-compiled.ts --out /out/chirper

FROM mirror.gcr.io/library/debian:bookworm-slim

ENV APP_ENV=production \
    LOG_LEVEL=warning \
    DB_MAX_CONNECTIONS=25 \
    PORT=8000

COPY --from=builder /out/chirper /usr/local/bin/chirper

EXPOSE 8000

ENTRYPOINT ["sh", "-c", "ulimit -n \"$(ulimit -Hn)\" 2>/dev/null || true; exec /usr/local/bin/chirper \"$@\"", "--"]
CMD ["serve-chirps"]
