FROM denoland/deno:2.9.8

WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_PROMPT=1

COPY deno.json server.ts ./

RUN deno cache --unstable-kv --unstable-no-legacy-abort server.ts

EXPOSE 8000
CMD ["run", "-A", "--unstable-kv", "--unstable-no-legacy-abort", "server.ts"]
