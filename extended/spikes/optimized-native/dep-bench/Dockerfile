FROM denoland/deno:2.9.8

WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_PROMPT=1

COPY deno.json server.ts h423.ts ./

RUN deno cache --minimum-dependency-age=0 --unstable-kv --unstable-no-legacy-abort server.ts && \
    deno cache --no-config h423.ts

EXPOSE 8000
CMD ["run", "-A", "--minimum-dependency-age=0", "--unstable-kv", "--unstable-no-legacy-abort", "server.ts"]
