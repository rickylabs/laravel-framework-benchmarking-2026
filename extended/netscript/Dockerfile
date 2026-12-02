FROM denoland/deno:2.9.8

WORKDIR /workspace

ENV DENO_DIR=/deno-dir \
    DENO_NO_PROMPT=1

COPY netscript-deno/contracts ./netscript-deno/contracts
COPY netscript-deno/database/mod.ts ./netscript-deno/database/mod.ts
COPY netscript-deno/database/shared ./netscript-deno/database/shared
COPY netscript-deno/services/chirps/deno.json ./netscript-deno/services/chirps/deno.json
COPY netscript-deno/services/chirps/src/domain ./netscript-deno/services/chirps/src/domain
COPY netscript-deno/services/chirps/src/application ./netscript-deno/services/chirps/src/application
COPY netscript-deno/services/chirps/src/adapters/memory-chirps-repository.ts ./netscript-deno/services/chirps/src/adapters/memory-chirps-repository.ts
COPY netscript-deno/services/chirps/src/routers ./netscript-deno/services/chirps/src/routers
COPY netscript-deno/services/chirps/src/router.ts ./netscript-deno/services/chirps/src/router.ts
COPY extended/netscript ./extended/netscript

WORKDIR /workspace/extended/netscript

RUN deno cache --unstable-kv --unstable-no-legacy-abort \
      shared/*.ts \
      enterprise-chirper/service.ts \
      enterprise-chirper/service_test.ts \
      in-process-vs-http.ts \
      sse-fanout.ts \
      rate-limit-overhead.ts \
      queue-throughput.ts \
      enterprise-workload-bench.ts

CMD ["deno", "task", "bench:e4"]
