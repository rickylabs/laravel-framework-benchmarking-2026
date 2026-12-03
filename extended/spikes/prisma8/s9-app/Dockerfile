FROM denoland/deno:2.9.8 AS builder

WORKDIR /app

ENV DENO_DIR=/deno-dir \
    DENO_NO_PROMPT=1 \
    PRISMA_DISABLE_TELEMETRY=1

COPY deno.json ./deno.json
COPY prisma.config.ts ./prisma.config.ts
COPY src ./src

# Emit contract inside isolated CLI config, then compile runtime-only binary without CLI bloat.
RUN deno eval 'const c = JSON.parse(Deno.readTextFileSync("deno.json")); c.imports["prisma/config"] = "npm:prisma@8.0.0-rc.38/config"; Deno.writeTextFileSync("deno.cli.json", JSON.stringify(c, null, 2));' && \
    deno run --no-lock --config deno.cli.json --minimum-dependency-age=0 -A npm:prisma@8.0.0-rc.38 contract emit && \
    rm -rf node_modules deno.cli.json && \
    deno check --no-lock --minimum-dependency-age=0 --unstable-kv src/server.ts && \
    deno compile --no-lock --minimum-dependency-age=0 -A --unstable-kv -o /out/spike-s9-prisma8 src/server.ts

FROM mirror.gcr.io/library/debian:bookworm-slim

ENV APP_ENV=production \
    LOG_LEVEL=warning \
    ORM_BULK_MODE=createAndCount \
    DB_MAX_CONNECTIONS=20 \
    PORT=8000

COPY --from=builder /out/spike-s9-prisma8 /usr/local/bin/spike-s9-prisma8

EXPOSE 8000

ENTRYPOINT ["sh", "-c", "ulimit -n \"$(ulimit -Hn)\" 2>/dev/null || true; exec /usr/local/bin/spike-s9-prisma8 \"$@\"", "--"]
