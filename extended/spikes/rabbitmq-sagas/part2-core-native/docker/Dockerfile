FROM denoland/deno:2.9.8 AS builder

WORKDIR /app

ENV DENO_DIR=/deno-dir \
    DENO_NO_PROMPT=1

COPY deno.json ./deno.json
COPY src ./src

RUN deno compile --no-lock --no-check --quiet --unstable-kv --unstable-no-legacy-abort \
      --exclude-unused-npm --v8-flags=--max-old-space-size=1024 -A \
      --output /out/spike-sagas-native src/s3-app.ts

FROM mirror.gcr.io/library/debian:bookworm-slim

ENV APP_ENV=production \
    LOG_LEVEL=warning \
    TRANSPORT_BACKEND=inproc \
    APP_ROLE=all \
    PORT=8000

COPY --from=builder /out/spike-sagas-native /usr/local/bin/spike-sagas-native

EXPOSE 8000

ENTRYPOINT ["sh", "-c", "ulimit -n \"$(ulimit -Hn)\" 2>/dev/null || true; exec /usr/local/bin/spike-sagas-native \"$@\"", "--"]
