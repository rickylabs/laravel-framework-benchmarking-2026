# NetScript v0.0.10 Agent DX, Tooling & Telemetry Log

Empirical developer- and agent-experience log recorded while implementing:
1. `netscript-deno/` — Idiomatic NetScript `v0.0.10` + Deno `2.9.8` Chirper parity API (`MySQL 8.4` & `PostgreSQL 18`), scaffolded with `jsr:@netscript/cli@0.0.10`.
2. `extended/netscript/` — Differentiator benchmarks (`in-process-vs-http.ts`, `sse-fanout.ts`, `rate-limit-overhead.ts`, `queue-throughput.ts`) plus **Enterprise Chirper v2** (`enterprise-chirper/`) and **Workload E4** (`enterprise-workload-bench.ts`).

All measurements, byte/char counts, token estimates (`chars / 4`), latency numbers, and error outputs below were observed directly during tool execution in this workspace.

---

## 1. CLI Scaffolding & Codegen Transcript

| Step | Command | Outcome | Observed Notes |
| --- | --- | --- | --- |
| 1 | `deno run -A jsr:@netscript/cli@0.0.10 --help` | Pass | Discovered workspace/service/db/contract/agent subcommands. |
| 2 | `deno run -A jsr:@netscript/cli@0.0.10 init netscript-deno --dry-run ...` | Fail | Returned `os error 2: readdir '.../netscript-deno'` before creating directory. |
| 3 | `deno run -A jsr:@netscript/cli@0.0.10 init netscript-deno --db mysql --no-git --host all --with-docs --ci --yes` | Pass (~0.8s) | Created full NetScript workspace, `.agents/skills/`, `.mcp.json`, `.llm/tools/`, and `.netscript/docs/`. |
| 4 | `deno run -A jsr:@netscript/cli@0.0.10 agent init --with-docs --host all` | Pass | Re-run after adding service/DBs produced `294` prose files (`300` total files), `5 API packages / 32 export subpaths` in `.netscript/docs/MANIFEST.md`. |
| 5 | `netscript db add postgres --name postgres` | Pass | Added second Prisma v7 workspace under `database/postgres/`. |
| 6 | `netscript service add --name chirps` & `service generate` | Pass | Generated service skeleton + Aspire registration (`chirps`). |
| 7 | `netscript generate runtime-schemas` | Pass | Generated runtime schemas cleanly. |
| 8 | `netscript db generate` / `db generate --db all` | Fail | Bare command failed (`Unknown database target`) once 2 DBs existed; `--db all` tried `aspire start` (requiring `npx tsc@2.0.4`) even though `prisma generate` needs no DB/AppHost. |
| 9 | `deno task --cwd database/mysql db:generate` & `deno task --cwd database/postgres db:generate` | Pass (~60ms each) | Cleanly generated both Prisma 7 clients with `relationLoadStrategy` support. |

---

## 2. Skill & Context Retrieval Footprint (`bytes`, `chars`, `chars / 4`)

### 2.1 Consumer Skills vs Brute-Force Documentation

| Artifact | Bytes | Chars | Lines | Est. Tokens (`chars / 4`) |
| --- | ---: | ---: | ---: | ---: |
| `.agents/skills/netscript/SKILL.md` | 3,915 | 3,901 | 47 | 975.2 |
| `.agents/skills/netscript-build/SKILL.md` | 11,007 | 10,989 | 152 | 2,747.2 |
| `.agents/skills/netscript-operate/SKILL.md` | 3,187 | 3,165 | 67 | 791.2 |
| `.agents/skills/deno/SKILL.md` | 18,254 | 18,194 | 273 | 4,548.5 |
| `.agents/skills/aspire/SKILL.md` | 21,676 | 21,604 | 309 | 5,401.0 |
| **Core 5 Skills Total (Read Before Coding)** | **58,039** | **57,853** | **848** | **14,463.1** |
| `.agents/skills/netscript-design/SKILL.md` (present) | 15,660 | 15,602 | 100 | 3,900.5 |
| `.netscript/docs/llms.txt` (doc router) | 77,347 | 76,961 | 324 | 19,240.2 |
| `.netscript/docs/llms-full.txt` (full dump) | 3,262,680 | 3,255,035 | 50,755 | 813,758.8 |

**Retrieval Efficiency:** Reading the 5 targeted consumer skills (`14,463` tokens) consumed **98.22% fewer tokens** than loading `llms-full.txt` (`813,759` tokens), which exceeds a 200k context window on its own.

### 2.2 NetScript MCP Server (`scripts/mcp-call.ts`) Invocations

MCP transport: newline-delimited JSON-RPC over stdio (`deno run --no-lock --minimum-dependency-age=0 --config deno.json -A jsr:@netscript/cli@0.0.10 agent mcp --project-root .`).

| Tool | Arguments / Target | Status / Confidence | Payload `text_chars` | Est. Tokens (`text_chars / 4`) | Wire `rpc_bytes` | Notes |
| --- | --- | --- | ---: | ---: | ---: | --- |
| `tools/list` | — | 26 tools | — | **8,644.0** *(wire JSON)* | 34,576 | Full tool schema table returned cleanly. |
| `list_commands` | `{}` | 100 commands | 6,168 | 1,542.0 | 13,395 | Full CLI verb catalog in 1 call. |
| `doctor` | `{}` | `warn` (5p/4w/0f) | 3,464 | 866.0 | 7,519 | Instant workspace health overview. |
| `find_guidance` | `contract-first oRPC REST and RPC service` | `high` | 7,217 | 1,804.2 | 15,007 | Zero repo grepping needed. |
| `find_guidance` | `MySQL 8.4 with @netscript/prisma-adapter-mysql` | `high` | 6,430 | 1,607.5 | 13,464 | Exact package + adapter imports. |
| `find_guidance` | `PostgreSQL 18 database adapter` | `high` | 4,948 | 1,237.0 | 10,432 | Exact adapter export path. |
| `find_guidance` | `RFC 0011 @netscript/sdk/in-process createInProcessRpcLink` | `low` | 7,687 | 1,921.8 | 16,039 | Draft symbol name missed; fell back cleanly. |
| `find_guidance` | `RFC 0009 withStreamProxy SSE streams` | `low` | 6,500 | 1,625.0 | 13,588 | Returned general stream overview. |
| `find_guidance` | `RFC 0008 withProcedureRateLimit` | `low` | 6,219 | 1,554.8 | 12,965 | General rate-limit docs; exact sig via `search_exports`. |
| `find_guidance` | `@netscript/queue createTypedQueue createParallelQueue` | `high` | 8,855 | 2,213.8 | 18,670 | Actionable typed queue recipe. |
| `search_docs` | Query batch #1 (`step 106` id=2) | `count=0`, `low` | 157 | 39.2 | 456 | Returned fallback suggesting `find_export`/`search_exports`. |
| `search_docs` | Query batch #2 (`step 106` id=3) | `count=0`, `low` | 157 | 39.2 | 456 | Zero matches in prose corpus. |
| `search_docs` | Service stream proxy query (`step 106` id=4) | `count=1` | 345 | 86.2 | 861 | Matched `pages/reference/service` `withStreamProxy`. |
| `search_docs` | Auth docs query (`step 106` id=5) | `count=5` | 1,285 | 321.2 | 2,859 | Returned 5 auth/service snippets. |
| `search_docs` | `"rate limit"` (`step 110` id=5) | `count=5` | 1,574 | 393.5 | 3,487 | Matched `pages/reference/service` + 4 sibling hits. |
| `get_doc` | `pages/services-sdk/services` (`mode=extract`) | pass | 13,865 | 3,466.2 | 28,479 | Contract & router authoring patterns. |
| `get_doc` | `pages/reference/service` (`RPC, OpenAPI, and docs`, verbatim) | pass | 2,039 | 509.8 | 4,253 | Exact `withRPC`/`withOpenAPI`/`withDocs` options. |
| `get_doc` | `pages/reference/prisma-adapter-mysql` (`Connect Prisma Client`) | pass | 1,757 | 439.2 | 3,749 | Exact `PrismaMySql` constructor pattern. |
| `get_doc` | `pages/reference/database` (`PostgreSQL adapter`) | pass | 766 | 191.5 | 1,695 | Exact `createPostgresAdapter` imports. |
| `get_doc` | `pages/reference/sdk` (`@netscript/sdk/in-process`) | pass | 2,646 | 661.5 | 5,465 | Revealed shipped `createInProcessServiceClient` vs draft `createInProcessRpcLink`. |
| `get_doc` | `pages/reference/plugin-streams-core` (`/proxy`) | pass | 2,881 | 720.2 | 5,934 | Exact `bindStreamProxy` contract. |
| `get_doc` | `pages/reference/plugin-streams-core` (`/sse`) | pass | 2,849 | 712.2 | 5,883 | Durable Streams SSE frame contract. |
| `get_doc` | `pages/reference/service` (`mode=full`) | pass | 12,487 | 3,121.8 | 25,253 | Full `@netscript/service` reference page. |
| `find_export` | `createInProcessRpcLink` | `total=0` | 76 | 19.0 | 292 | Confirmed draft symbol not exported in `0.0.10`. |
| `search_exports` | `withProcedureRateLimit` | `total=3` | 1,293 | 323.2 | 2,837 | Returned exact `ServiceBuilder`, `ProcedureRateLimitKeyContext`, `ServiceProcedureRateLimitOptions`. |
| `search_exports` | `DeadLetterStorePort` | `total=22` | 8,399 | 2,099.8 | 17,697 | Returned `DeadLetterStorePort` + all queue DLQ adapters. |
| `execute_command` | `db list` | `default_deny` | 46 | 11.5 | 282 | Blocked by MCP policy allowlist (`db` not allowlisted). |
| `execute_command` | `contract list` | `pass` (418ms) | 293 | 73.2 | 769 | Verified contract discovery cleanly. |
| `execute_command` | `service list` (`x2`) | `pass` (400–487ms) | 281 | 70.2 | 743 | Verified `chirps` service discovery. |
| `execute_command` | `plugin doctor` (`x2`) | `pass` (873–997ms) | 958 | 239.5 | 2,120 | Reported plugin + runtime manifest health. |

**Observation on MCP Wire Efficiency:** Every structured MCP response duplicates the payload once as serialized JSON string inside `result.content[].text` and once as JSON object inside `result.structuredContent` (roughly doubling JSON-RPC wire bytes vs `text_bytes`, e.g., `list_commands`: `6,168` text bytes vs `13,395` RPC bytes).

---

## 3. Code Size, Validation Gates & AI Iteration Speed

| Metric / Check | Scope | Result |
| --- | --- | --- |
| Chirper parity contracts (`netscript-deno/contracts/`) | `4` `.ts` files | `159` lines (`5,267` bytes) |
| Chirper parity service (`netscript-deno/services/chirps/src/`) | `11` `.ts` files | `448` lines (`14,536` bytes) |
| Extended differentiator suite + Enterprise v2 (`extended/netscript/`) | `13` files | `3,219` lines (`109,294` bytes) |
| `.llm/tools/run-deno-check.ts --root contracts --root database --root services` | `177` files | `0` errors (`2` batches) |
| `.llm/tools/run-deno-lint.ts --root contracts --root database/shared --root services` | `18` files | `0` lint findings |
| `.llm/tools/quality/scan-code-quality.ts --no-prompt --allow-read --allow-env` | `contracts`, `database/shared`, `services` | `ok: true`, `0` findings |
| `.llm/tools/validation/check-aspire-host-ports.ts aspire` | `28` files | `0` findings |
| `deno task check --skip-apphost` | `152` workspace files | `ok: true` |
| `deno task --cwd services/chirps test` | Chirper unit/HTTP suite | `1 passed, 0 failed` (`42ms`) |
| `deno test -A --unstable-kv --unstable-no-legacy-abort enterprise-chirper/service_test.ts` | Enterprise Chirper v2 suite | `1 passed, 0 failed` (`342ms`) |

---

## 4. Concrete DX Wins Observed

1. **Single-Contract Multi-Projection Velocity:** Writing `contracts/versions/v1/chirps.contract.ts` (`130` lines) and `extended/netscript/enterprise-chirper/contract.ts` projected REST endpoints (`/api/v1/*`), OpenAPI 3.1 (`/api/openapi.json`), Scalar UI (`/api/docs`), oRPC (`/api/rpc/*`), typed HTTP SDK clients (`createServiceClient`), RFC 0011 in-process BFF clients (`createInProcessServiceClient`), and RFC 0012 procedure access policies from a single Zod 4 source of truth.
2. **Typed Error Envelopes (`@netscript/contracts`):** `notFound()` and `validationFailed()` enforce typed HTTP `404 NOT_FOUND` and `422 VALIDATION_ERROR` payloads cleanly across REST and oRPC without custom boilerplate.
3. **Enterprise Guardrails Built Into `ServiceBuilder`:** Layering `.withAuthn()`, `.withAuthz({ authorizer: createContractAuthorizer(...) })`, `.withBodyLimit()`, `.withProcedureRateLimit()` (GCRA rolling quotas + `Retry-After`), `.withStreamProxy()`, `@netscript/kv` `watch()`, and `@netscript/queue` (`createTypedQueue` + `DeadLetterStorePort`) composes declaratively in `extended/netscript/enterprise-chirper/service.ts`.
4. **Prisma v7 `relationLoadStrategy: 'join'` Support on Dual Backends:** Enabling `previewFeatures = ["relationJoins"]` worked cleanly on both MySQL 8.4 (`@netscript/prisma-adapter-mysql@0.0.10`, `425.9` vs `419.3` sequential 200-req RPS) and PostgreSQL 18 (`@prisma/adapter-pg`, `390.0` vs `359.4` sequential 200-req RPS, `+8.5%`), eliminating the 2-query author N+1 round-trip.

---

## 5. Concrete NetScript `v0.0.10` Friction, Bugs & Gaps Discovered

1. **`@netscript/prisma-adapter-mysql@0.0.10` lacks `allowPublicKeyRetrieval` / insecure `ssl` pass-through (HIGH DX BUG):**
   - Verified in `/home/agent/projects/netscript/repo/packages/prisma-adapter-mysql/src/adapter.ts:732-750`: `toMysql2PoolOptions` never forwards `allowPublicKeyRetrieval` or non-CA `ssl` options.
   - Against stock `mysql:8.4` (`caching_sha2_password` default), a cold un-warmed plain-TCP login fails in `mysql2/promise` with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`.
   - Note: In `harness/run-app.ts`, `harness/docker.ts`'s `waitForDb()` executes `docker exec ... mysql -uroot -pchirper -e "SELECT 1;"` via UNIX socket first (followed by `prisma migrate deploy`), which warms MySQL's `caching_sha2_password` fast-auth memory cache for `root`, allowing `chirper-netscript-deno:latest` to pass `400/400` checks (`k6ExitCode: 0`) in `harness/run-app.ts`. Plain-TCP deployments without socket warmup or TLS remain broken until `toMysql2PoolOptions` supports `allowPublicKeyRetrieval` or TLS CA configuration.
   - Secondary adapter issue: `performIO` (`adapter.ts:176-180`) only treats `SELECT`/`SHOW`/`DESCRIBE`/`EXPLAIN` as result queries; `WITH ... SELECT` CTEs would take the `execute()` branch.
2. **`@netscript/database@0.0.10` Adapter Pool-Size & Prisma 7 Contract Gaps:**
   - `MysqlAdapter` drops `poolSize` if `connectionString` omits `?poolSize=` (`database/mysql/mod.ts` parses via `parseMysqlConnectionString` and passes `poolSize` explicitly to `PrismaMySql`).
   - `PostgresAdapter.getDriverAdapter()` lacks Prisma 7's `adapterName` property (`TS2741` against `SqlDriverAdapterFactory`) and drops `poolSize` when creating `PrismaPg` (`database/postgres/mod.ts` constructs `new PrismaPg({ connectionString, max: poolSize })` directly; removed the unused `createPostgresAdapter` instantiation flagged in the Fable 5.2 audit).
3. **`@netscript/logger@0.0.10` Env Var & Level Name Mismatch:**
   - Reads `NETSCRIPT_LOG_LEVEL` (ignoring standard `LOG_LEVEL`) and requires `'warning'` rather than `'warn'`. Our service entrypoints explicitly bridge `LOG_LEVEL` -> `NETSCRIPT_LOG_LEVEL`.
4. **CLI Multi-DB & Dry-Run Gaps (`@netscript/cli@0.0.10`):**
   - `netscript init netscript-deno --dry-run` failed trying to read the not-yet-created target directory.
   - Adding a second DB workspace (`postgres` alongside `mysql`) broke bare `netscript db generate` (`Unknown database target`), and `--db all` tried running `aspire start` (pulling `npx tsc@2.0.4`) instead of running workspace `db:generate` tasks.
5. **Docs Generator Scope (`agent init --with-docs`) & Search Indexing:**
   - `.netscript/docs/MANIFEST.md` only indexed the 5 packages declared in root `netscript-deno/deno.json`, omitting packages imported inside workspace members (`@netscript/service`, `@netscript/database`, `@netscript/queue`, `@netscript/sdk`).
   - MCP `search_docs` returned `0` hits for `withProcedureRateLimit` while `search_exports` immediately found all 3 typed exports; `find_guidance` returned `"low"` confidence on RFC-numbered queries (`createInProcessRpcLink`, which shipped as `createInProcessServiceClient`).
6. **Skill & Tool Doc Mismatches:**
   - `.agents/skills/netscript-build/SKILL.md` shows `deno run --allow-read .llm/tools/quality/scan-code-quality.ts`, which omits `--allow-env` (causing an interactive `GITHUB_TOKEN` prompt unless `--no-prompt --allow-env` is supplied).
   - `check-aspire-host-ports.ts` lives under `.llm/tools/validation/` and scans `.llm/` self-definitions if run on `.` instead of `aspire`.
7. **`@netscript/contracts@0.0.10` + `deno lint` (`no-slow-types`):**
   - Several `@netscript/contracts` helper exports erase internal `_zod` metadata, forcing explicit `z.ZodType<Output, Input>` and `Implementer<...>` annotations in `contracts/` to satisfy `no-slow-types` without triggering `scan-code-quality.ts`'s `unsafe-cast` rule.
8. **`@netscript/queue@0.0.10` SQLite Contention & `nativeRetrial` Behavior:**
   - Opening the same SQLite path from both `DenoKvAdapter` (`@netscript/kv` / `createKvRateLimitStore`) and `createTypedQueue` (`Deno.openKv` internally) triggers `TypeError: database is locked` under concurrent atomic writes; isolating `queueKvPath` from `kvPath` eliminates lock contention completely.
   - `createKvRateLimitStore` fails closed (returning `allowed: false` / HTTP `429`) when many concurrent writers contend on a single hot KV key (observed at `c=12` when anonymous reads shared one `v1.chirps.list:public` key). Separating read/general edge rate limits (`createMemoryRateLimitStore` GCRA) from distributed per-principal write quotas (`createKvRateLimitStore` GCRA) resolved contention cleanly.
   - For local SQLite `QueueProvider.DenoKv`, `createQueue` sets `nativeRetrial = true` and bypasses `QueueOptions.retryAttempts`; listeners must inspect `MessageContext.deliveryCount` and call `ctx.nack({ requeue: false, reason: 'max_attempts_exceeded' })` to flush terminal failures into `DeadLetterStorePort`.
9. **Router Nesting Asymmetry Between OpenAPI REST & `@netscript/sdk`:**
   - OpenAPI REST serves `.route({ path })` relative to `apiPath` (`/api/v1`) regardless of router depth, whereas `createServiceClient` / `createInProcessServiceClient` (`routerName: 'chirps'`) AND `createContractAuthorizer` require both the service router and contract policy object to nest `{ v1: { chirps: ... } }`.

---

## 6. Verified Container & Smoke Verification Summary (`DOCKER_HOST=tcp://framework-bench-dind:2375`)

| Image / Suite | Size | Runtime Pinning / Network | Observed Verification |
| --- | ---: | --- | --- |
| `chirper-netscript-deno:latest` | `622.66 MB` (`593.81 MiB`) | `1 vCPU (cpu 2), 4g`, `mysql:8.4` (`4 vCPU`) | Offline `--internal` `db:migrate-seed` pass; `harness/run-app.ts --profile smoke` exit `0`, `402/402` checks (`100.00%`), `0` HTTP fails, `175.4 MiB` idle RAM. |
| `chirper-netscript-deno-pg:latest` | `624.86 MB` (`595.92 MiB`) | `1 vCPU (cpu 2), 4g`, `postgres:18` (`4 vCPU`) | Offline `--internal` `db:migrate-seed` pass; `harness/run-app.ts --profile smoke` exit `0`, `398/398` checks (`100.00%`), `0` HTTP fails, `156.1 MiB` idle RAM. |
| `chirper-netscript-extended:latest` | `365 MB` | `1 vCPU (cpu 2), 4g`, `--network none` | Offline `enterprise-chirper/service_test.ts` pass (`336ms`), Workload E4 (`200` reqs/pass) `0` unexpected failures. |

---

## 7. Bundle-First -> `deno compile` AOT + V8 Flags Optimization (`#36`, `#40`, `#42`)

Implemented NetScript's production compilation pipeline (`compile-bundler.ts`, `compile-runner.ts`, `v8-profiles.ts`) in `scripts/build-compiled.ts`, `services/chirps/src/cli.ts`, `cli.mysql.ts`, `cli.pg.ts`, `database/shared/chirper-ddl.ts`, `Dockerfile.compiled`, and `Dockerfile.compiled-pg`.

### 7.1 Bundle Tree-Shaking & Binary/Image Size Impact

| Configuration | Bundle Size | Single Binary Size | Final Runtime Image (`debian:bookworm-slim`) |
| --- | ---: | ---: | ---: |
| Uncompiled (`denoland/deno:2.9.8` + `DENO_DIR` + `node_modules`) | — | — | `622.66 MB` (MySQL) / `624.86 MB` (PG) |
| Compiled w/ `@prisma/client` & `@orpc/*` externalized | `5.12 MiB` (MySQL) / `4.14 MiB` (PG) | `178.12 MiB` / `180.33 MiB` | — |
| **Bundle-First Tree-Shaken (`@prisma/client`, `@orpc/*`, drivers bundled)** | **`9.67 MiB`** (MySQL) / **`8.83 MiB`** (PG) | **`109.81 MiB`** / **`108.97 MiB`** | **`190.03 MB`** (MySQL) / **`189.13 MB`** (PG) |

Key compilation findings verified on host Deno `2.9.8`:
- Externalizing `@prisma/client` via `--external @prisma/client` causes `deno compile` to embed the full `@prisma/client` package directory (all 4 Prisma WASM engines) and leaves subpath imports (`@prisma/client/runtime/client`, `@orpc/server/fetch`) bare; letting `deno bundle --platform=deno --minify` bundle `@prisma/client`, `@orpc/*`, `mysql2`, and `pg` directly yields **zero external npm imports** and **1 Prisma query compiler WASM engine** per binary (`activeProvider: "mysql"` vs `"postgresql"`), saving ~`69 MiB` per binary and **3.28x–3.30x** container image size!
- Static `deno bundle` follows dynamic `await import('./postgres/mod.ts')` inside `database/mod.ts`; splitting `cli.mysql.ts` and `cli.pg.ts` onto direct `database/shared/{types,chirper-ddl}.ts` imports keeps MySQL and PostgreSQL compilation graphs completely disjoint.

### 7.2 V8 Flags A/B Benchmark (`service-default` vs `api-throughput`, 1 vCPU, 2,000 reqs `c=32`)

- **`service-default`** (`v8-profiles.ts` default): `--single-threaded,--optimize-for-size,--max-old-space-size=256,--no-sparkplug`
- **`api-throughput` (initial A/B run)**: `--single-threaded,--max-old-space-size=256` (keeps Sparkplug/TurboFan JIT enabled; subsequently updated to `--max-old-space-size=1024` in §7.4 after sustained ramp/ceiling OOM testing)

| Backend | Profile | `READY_MS` | Idle Mem | Post-Load Mem | 2k Burst RPS | p50 / p95 / p99 (ms) | Winner |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| **MySQL 8.4** | `service-default` | `130.6 ms` | `67.90 MiB` | `136.3 MiB` | `598.5` | `49.68 / 84.60 / 124.64` | |
| **MySQL 8.4** | **`api-throughput`** | **`45.6 ms`** | `71.84 MiB` | `240.1 MiB` | **`1,056.1` (+76.5%)** | **`25.85 / 60.09 / 82.36`** | **Yes** |
| **Postgres 18** | `service-default` | `13.1 ms` | `46.32 MiB` | `86.1 MiB` | `606.4` | `50.49 / 82.57 / 107.13` | |
| **Postgres 18** | **`api-throughput`** | `89.6 ms` | `47.87 MiB` | `193.8 MiB` | **`1,018.1` (+67.9%)** | **`27.64 / 58.89 / 74.54`** | **Yes** |

`api-throughput` is baked into both `Dockerfile.compiled` and `Dockerfile.compiled-pg` (configurable via `--build-arg V8_PROFILE=service-default`). Harness smoke runs confirmed idle RAM dropped from **`175.4 -> 88.02 MiB`** (MySQL) and **`156.1 -> 65.07 MiB`** (PG), both passing **`402/402` (`100.00%`)** k6 checks with `0` HTTP failures.

### 7.3 Cold `mysql:8.4` `caching_sha2_password` Reproduction & `bench:e4` CAS Fixes (`#39`, `#40`, `#42`)

1. **Exact `#40` Reproduction in `chirper migrate`:** Removing Prisma's Rust CLI from the compiled image exposed `@netscript/prisma-adapter-mysql@0.0.10`'s missing `allowPublicKeyRetrieval` pass-through against `mysql2 >= 3.24.6` over cold plain TCP: `Server requested authentication using caching_sha2_password, which needs the server's RSA public key... set allowPublicKeyRetrieval to true`. (In uncompiled `netscript-deno`, Prisma's Rust `migrate deploy` accidentally warmed MySQL's `root@%` TCP fast-auth cache before `mysql2` connected, whereas `waitForDb()`'s `docker exec mysql -uroot` only warmed `root@localhost` socket.) Per `#42` Option A, `database/mysql/mod.ts` and `chirper serve` remain 100% on unmodified `@netscript/prisma-adapter-mysql@0.0.10`, while `cli.mysql.ts` runs a one-shot `?allowPublicKeyRetrieval=true` `SELECT 1` during `migrate` only.
2. **Workload E4 (`bench:e4`) Contention Fix (`#39`):** Under 16-way concurrent in-process load (`c=16`), 8 `WRITER_TOKENS` exhausted `createKvRateLimitStore`'s default `maxAttempts: 8` SQLite CAS retries and threw `429 RATE_LIMITED`, deadlocking shutdown when `instance.stop()` ran before `sseCollector.stop()`. Setting `maxAttempts: 32`, expanding to 32 `WRITER_TOKENS`, and stopping `sseCollector` first in `finally` yielded `0` unexpected failures in `chirper-netscript-extended:latest` (`852.96 RPS` HTTP REST / `942.80 RPS` in-process BFF, `601` queue jobs drained, `2,900` SSE frames across 20 subscribers).

### 7.4 Sustained-Load V8 Heap Cap Discovery & `--max-old-space-size=1024` Fix (`#45`, `#47`, `#49`)

1. **Upstream `256 MB` Windows Service Default OOMs Under Sustained High-RPS API Load:**
   - Upstream NetScript `packages/cli/src/kernel/constants/windows.ts` (`DEFAULT_V8_HEAP_MB.service = 256`) and `v8-profiles.ts` (`getV8Profile`) cap microservice old-space at `256 MB` for co-located Windows hosts.
   - During `@bench-runner`'s full compiled runs (archived under `results/archive-v8-256mb/`), `--max-old-space-size=256` delivered huge low-load and startup gains (`steady` idle RAM **-50.7%** on MySQL `88.0 MiB` and **-56.6%** on PG `65.7 MiB`; steady peak RAM **-37.9%** / **-38.4%**; cold-start p50 **2.18x** faster at `357 ms` MySQL / **2.50x** faster at `325 ms` PG), **but hit V8 heap OOM under sustained multi-minute peak load**:
     - **MySQL `ramp` (`1 -> 2k RPS`, `#45`):** Crashed (`pids: 2 -> 0`, `343.6 MiB` container RSS) ~11 minutes in right after winning window 64 at `1,075.3 RPS` (`2.19 ms` p50), whereas uncompiled `netscript-deno` expanded naturally to `670.3 MiB` RSS and held `1,174.7 RPS`.
     - **Postgres 18 `ceiling` (`#47`):** Crashed after window 1 (`917.1` median RPS across 3 trials, `259.8 MiB` RSS crash).
2. **`--max-old-space-size=1024` Mitigation (`scripts/build-compiled.ts`):**
   - Updated `V8_PROFILES['api-throughput']` to `['--single-threaded', '--max-old-space-size=1024']`, retaining single-threaded memory savings and full JIT while providing 4x V8 heap headroom inside `4 GiB` containers.
   - Rebuilt `chirper-netscript-compiled:latest` (`190.03 MB`, binary `109.83 MiB`) and `chirper-netscript-compiled-pg:latest` (`189.13 MB`, binary `108.97 MiB`) and smoke-verified both via `harness/run-app.ts --profile smoke` (`k6ExitCode: 0`, `88.01 MiB` MySQL / `66.01 MiB` PG idle RAM).

### 7.5 Fable 5.2 Audit Fixes (`ulimit -n` + Removing `--single-threaded`, `#56`)

1. **Compiled Binary `EMFILE` (`os error 24`) & `--single-threaded` Bottleneck:**
   - Even with `--max-old-space-size=1024`, compiled binaries (`--single-threaded`) still exited at >913–1,042 RPS overload (`#52`: `635.9 MiB` RSS on MySQL `ramp`, `300.7–361.5 MiB` RSS on PG `ceiling`).
   - Claude Fable 5.2 (`xhigh`) identified `EMFILE` (`os error 24: Too many open files`) as the root cause: `deno run` raises soft `nofile` to the hard limit (`524,288`) at startup, whereas `deno compile` binaries inherit Docker's default soft `ulimit -Sn 1024`, exhausting FDs before hitting `1 GiB` heap; removing `--single-threaded` also restores V8 GC/JIT background threads for tail-latency headroom.
2. **Pre-Fable Evidence Preservation & R1b/R2 Container Fixes:**
   - Tagged `chirper-netscript-compiled:latest` (`8d3a1c5def34`, `190.03 MB`) as `chirper-netscript-compiled:pre-fable` before rebuilding.
   - Updated `Dockerfile.compiled` and `Dockerfile.compiled-pg` to an app-only shell entrypoint (`ENTRYPOINT ["sh", "-c", "ulimit -n \"$(ulimit -Hn)\" 2>/dev/null || true; exec /usr/local/bin/chirper \"$@\"", "--"]`) raising PID 1 `/usr/local/bin/chirper` soft/hard `Max open files` from `1024` to **`524288`**.
   - Updated `scripts/build-compiled.ts` `V8_PROFILES['api-throughput']` to heap-only `['--max-old-space-size=1024']` (no `--single-threaded`, Sparkplug enabled).
   - Removed the unused `createPostgresAdapter` instantiation from `database/postgres/mod.ts`.
   - Rebuilt and verified `chirper-netscript-compiled:latest` (`190.03 MB` / `181.23 MiB`, bundle `9.7 MiB`, binary `109.83 MiB`) and `chirper-netscript-compiled-pg:latest` (`189.13 MB` / `180.36 MiB`, bundle `8.83 MiB`, binary `108.97 MiB`): both report `after soft=524288 hard=524288`, pass live `migrate` (`10 authors, 200 chirps`) + `serve` (`/up` 200, `/api/v1/chirps` 200 with 50/200 rows), and show `Max open files 524288 524288 files` on PID 1.
