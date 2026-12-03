FROM denoland/deno:2.9.8 AS builder

WORKDIR /app

ENV DENO_DIR=/deno-dir \
    DENO_NO_PROMPT=1

COPY deno.json ./deno.json
COPY src ./src

RUN deno compile --no-lock --no-check --quiet --unstable-kv --unstable-no-legacy-abort \
      --exclude-unused-npm --v8-flags=--max-old-space-size=1024 -A \
      --output /out/spike-rabbit-s3 src/s3-app.ts

FROM mirror.gcr.io/library/debian:bookworm-slim

ENV APP_ENV=production \
    LOG_LEVEL=warning \
    SAGA_STORE=postgres \
    DENO_KV_PATH=/var/lib/spike/s3.sqlite \
    PORT=8000

RUN mkdir -p /var/lib/spike

COPY --from=builder /out/spike-rabbit-s3 /usr/local/bin/spike-rabbit-s3

EXPOSE 8000

ENTRYPOINT ["sh", "-c", "ulimit -n \"$(ulimit -Hn)\" 2>/dev/null || true; exec /usr/local/bin/spike-rabbit-s3 \"$@\"", "--"]
