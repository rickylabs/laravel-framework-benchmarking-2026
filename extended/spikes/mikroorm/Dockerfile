FROM denoland/deno:2.9.8 AS builder

WORKDIR /app

ENV DENO_DIR=/deno-dir \
    DENO_NO_PROMPT=1

COPY deno.json ./deno.json
COPY src ./src
COPY scripts ./scripts

RUN deno cache --no-lock src/entry-pg.ts src/entry-mysql.ts && \
    deno check --no-lock --unstable-kv src/entry-pg.ts src/entry-mysql.ts && \
    deno run --no-lock -A scripts/build-compiled.ts --out-dir /out --engine all

FROM mirror.gcr.io/library/debian:bookworm-slim

ENV APP_ENV=production \
    LOG_LEVEL=warning \
    DB_ENGINE=postgres \
    ORM_MODE=uow \
    SPIKE_MODE=s9 \
    DB_MAX_CONNECTIONS=20 \
    PORT=8000

COPY --from=builder /out/spike-mikroorm-pg /usr/local/bin/spike-mikroorm-pg
COPY --from=builder /out/spike-mikroorm-mysql /usr/local/bin/spike-mikroorm-mysql

EXPOSE 8000

ENTRYPOINT ["sh", "-c", "ulimit -n \"$(ulimit -Hn)\" 2>/dev/null || true; if [ \"${DB_ENGINE:-postgres}\" = \"mysql\" ]; then exec /usr/local/bin/spike-mikroorm-mysql \"$@\"; else exec /usr/local/bin/spike-mikroorm-pg \"$@\"; fi", "--"]
CMD ["serve"]
