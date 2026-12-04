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

RUN deno eval --no-config 'Deno.writeTextFileSync("/app/deno.json", JSON.stringify({ workspace: ["./contracts", "./database/mysql", "./services/chirps"], catalog: { zod: "^4.6.7" }, tasks: { "db:migrate-seed": "deno run -A --no-check services/chirps/src/main.mysql.ts migrate" }, minimumDependencyAge: { age: "P1D", exclude: ["jsr:@netscript/ai","jsr:@netscript/aspire","jsr:@netscript/auth-better-auth","jsr:@netscript/auth-kv-oauth","jsr:@netscript/auth-workos","jsr:@netscript/bench","jsr:@netscript/cli","jsr:@netscript/config","jsr:@netscript/contracts","jsr:@netscript/cron","jsr:@netscript/database","jsr:@netscript/directory-ldap","jsr:@netscript/fresh","jsr:@netscript/fresh-ui","jsr:@netscript/kv","jsr:@netscript/logger","jsr:@netscript/mcp","jsr:@netscript/plugin","jsr:@netscript/plugin-ai","jsr:@netscript/plugin-ai-core","jsr:@netscript/plugin-auth","jsr:@netscript/plugin-auth-core","jsr:@netscript/plugin-directory-core","jsr:@netscript/plugin-sagas","jsr:@netscript/plugin-sagas-core","jsr:@netscript/plugin-streams","jsr:@netscript/plugin-streams-core","jsr:@netscript/plugin-triggers","jsr:@netscript/plugin-triggers-core","jsr:@netscript/plugin-workers","jsr:@netscript/plugin-workers-core","jsr:@netscript/prisma-adapter-mysql","jsr:@netscript/queue","jsr:@netscript/runtime-config","jsr:@netscript/sdk","jsr:@netscript/service","jsr:@netscript/telemetry","jsr:@netscript/watchers"] }, nodeModulesDir: "auto", unstable: ["raw-imports", "kv", "sloppy-imports"] }, null, 2) + "\n")'

RUN MYSQL_URI="mysql://root:root@127.0.0.1:3306/chirper" \
    deno run -A --allow-scripts=npm:prisma,npm:@prisma/engines --minimum-dependency-age=0 npm:prisma@^7.10.1 generate --generator client --config database/mysql/prisma.config.ts && \
    deno run -A database/mysql/scripts/patch-prisma-client.ts && \
    deno run -A --allow-scripts=npm:prisma,npm:@prisma/engines --minimum-dependency-age=0 npm:prisma@^7.10.1 -v && \
    deno cache --unstable-no-legacy-abort services/chirps/src/main.mysql.ts database/mysql/mod.ts database/mysql/scripts/migrate-and-seed.ts

EXPOSE 8000

ENTRYPOINT []
CMD ["deno", "run", "-A", "--no-check", "--unstable-no-legacy-abort", "services/chirps/src/main.mysql.ts"]
