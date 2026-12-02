FROM denoland/deno:2.9.8

WORKDIR /app

ENV DENO_DIR=/deno-dir \
    APP_ENV=production \
    LOG_LEVEL=warning \
    DB_PROVIDER=mysql \
    DB_MAX_CONNECTIONS=20 \
    PORT=8000 \
    DENO_NO_PROMPT=1

COPY contracts ./contracts
COPY database/mod.ts ./database/mod.ts
COPY database/shared ./database/shared
COPY database/mysql ./database/mysql
COPY database/scripts ./database/scripts
COPY services/chirps ./services/chirps

RUN printf '{\n  "workspace": ["./contracts", "./database/mysql", "./services/chirps"],\n  "catalog": { "zod": "^4.6.7" },\n  "tasks": {\n    "db:migrate-seed": "deno run -A --no-check services/chirps/src/main.mysql.ts migrate"\n  },\n  "minimumDependencyAge": {\n    "age": "P1D",\n    "exclude": [\n      "jsr:@netscript/config",\n      "jsr:@netscript/contracts",\n      "jsr:@netscript/database",\n      "jsr:@netscript/kv",\n      "jsr:@netscript/logger",\n      "jsr:@netscript/plugin",\n      "jsr:@netscript/prisma-adapter-mysql",\n      "jsr:@netscript/sdk",\n      "jsr:@netscript/service",\n      "jsr:@netscript/telemetry"\n    ]\n  },\n  "nodeModulesDir": "auto",\n  "unstable": ["raw-imports", "kv", "sloppy-imports"]\n}\n' > /app/deno.json

RUN MYSQL_URI="mysql://root:root@127.0.0.1:3306/chirper" \
    deno run -A --allow-scripts=npm:prisma,npm:@prisma/engines --minimum-dependency-age=0 npm:prisma@^7.10.1 generate --generator client --config database/mysql/prisma.config.ts && \
    deno run -A database/mysql/scripts/patch-prisma-client.ts && \
    deno run -A --allow-scripts=npm:prisma,npm:@prisma/engines --minimum-dependency-age=0 npm:prisma@^7.10.1 -v && \
    deno cache --unstable-no-legacy-abort services/chirps/src/main.mysql.ts database/mysql/mod.ts database/mysql/scripts/migrate-and-seed.ts

EXPOSE 8000

ENTRYPOINT []
CMD ["deno", "run", "-A", "--no-check", "--unstable-no-legacy-abort", "services/chirps/src/main.mysql.ts"]
