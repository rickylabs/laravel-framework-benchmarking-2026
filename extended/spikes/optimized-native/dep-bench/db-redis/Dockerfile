FROM denoland/deno:2.9.8

WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_PROMPT=1

COPY dep-bench/db-redis/deno.json dep-bench/db-redis/server.ts ./
COPY rust-crates/artifacts/libspike_native.so /app/libspike_native.so

RUN deno cache --minimum-dependency-age=0 --unstable-kv --unstable-no-legacy-abort server.ts

EXPOSE 8000
CMD ["run", "-A", "--minimum-dependency-age=0", "--unstable-kv", "--unstable-no-legacy-abort", "server.ts"]
