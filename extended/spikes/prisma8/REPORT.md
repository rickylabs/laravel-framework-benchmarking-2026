# Spike Lane 1: Prisma 8 Latest RC (`prisma8`) Evaluation Report

**Verdict: `WAIT` (Do Not Switch on `#313`; Keep & Upgrade Prisma 7 + `#2736` in NetScript `0.0.11`)**

Prisma 8 solves Deno packaging friction (zero `patch-prisma-client.ts`, zero `@prisma/engines` native binary, deterministic `contract emit`, first-class `.forUpdate()`, and a **3.99x faster** 100-row bulk insert). However, on 1-vCPU PostgreSQL 18 workloads its new JS/async ORM runtime regresses single-row and paginated reads by **2.35x–3.32x** on Track S9, collapses 1-vCPU Phase C HTTP+PG `ceiling` throughput by **2.84x** (`323.8` vs `919.9` clean RPS), inflates S9 peak RAM **2.74x** (`485.3` vs `177.0 MiB`), slows cold starts **2.12x–2.99x**, more than doubles incremental `deno check` latency (`2,213.3` vs `930.3 ms` p50), and carries **526 breaking/upgrade changes** across `8.0.0-rc.1 -> 8.0.0-rc.27`.

---

## 1. Versions & Test Setup

- **Prisma 8 packages tested:** `prisma@8.0.0-rc.38`, `@prisma/orm-postgres@8.0.0-rc.27`, `@prisma/orm-toolchain@8.0.0-rc.27`, `@prisma/orm-family-sql@8.0.0-rc.27`, `@prisma/orm-framework@8.0.0-rc.27`, `@prisma/orm-target-postgres@8.0.0-rc.27`
- **Peer dependencies:** `pg@^8.22.0` (`8.23.1` resolved in Deno), `@types/pg@^8.20.0`, `temporal-polyfill@^1.0.8` (`1.0.9`), `arktype@^2.2.9`
- **NetScript stack & DB:** Deno `2.9.8` (V8 `15.0.245.2-rusty`, TypeScript `6.0.3`), `@netscript/service@0.0.10`, `@netscript/logger@0.0.10`, `@netscript/contracts@0.0.10`, `@orpc/server@^1.16.6` (`1.17.3`), `zod@^4.6.7`, `postgres:18`
- **Container & CPU pinning (`DOCKER_HOST=tcp://framework-bench-dind:2375`):**
  - **Track S9:** App `1.0 vCPU` (`--cpuset-cpus=2`, `4g` RAM), Postgres 18 `4.0 vCPU` (`--cpuset-cpus=4,5,12,13`, `4g` RAM), `s9-driver.ts` (`c=16`, `bulk c=4` 100 rows/POST, `5,000 ms`/op).
  - **Phase C HTTP+PG:** App `1.0 vCPU` (`--cpuset-cpus=2`), `chirper-proxy:latest` `2.0 vCPU` (`3,11`), Postgres 18 `4.0 vCPU` (`4,5,12,13`), `chirper-k6:latest` `2.0 vCPU` (`6,7`). *Scope note:* executed 15-trial cold starts (source + compiled), 3-minute `ceiling` (`100 -> 10,000 RPS`, source + compiled), and 5-minute `steady` (`50 RPS`, source). The 20-minute `ramp` (`1 -> 2,000 RPS`) was omitted after `ceiling` saturated 1 vCPU at `~500 RPS` (`323.8 / 363.0` clean winning-window RPS); matching `ceiling` and `steady` baselines are compared directly, with Phase C `ramp` baselines shown for context.

---

## 2. Before vs. After Benchmark Results

### 2.1 Wave F1 Track S9 — PostgreSQL 18 (`1` App vCPU / `4` DB vCPU, `5s`/op)

| Stack / Target | PK `c=16` (RPS, p50/p99 ms) | Page 50+COUNT (RPS, p50/p99 ms) | JSONB Filter (RPS, p50/p99 ms) | Bulk 100r `c=4` (RPS, rows/s, p50/p99) | Lock Inc `c=16` (RPS, p50/p99 ms) | Lost Updates | App Peak RAM (MiB) | App Image (MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **NetScript Prisma 8 PG (`createAndCount`)** | `2,225.76` (`5.98 / 19.53`) | `747.19` (`19.89 / 50.82`) | `727.01` (`21.74 / 40.06`) | **`388.05`** (`38,805`, `9.50 / 30.31`) | `630.28` (`11.60 / 161.37`) | `0` | `485.30` *(idle `175.8`)* | `269.58` |
| **NetScript Prisma 8 (`createAll` / `sql.insert` W4)** | — | — | — | `265.94` (`26,594`) / `407.87` (`40,787`) | — | — | — | `269.58` |
| **NetScript Prisma 7 PG** *(baseline)* | **`7,397.57`** (`1.71 / 7.77`) | **`1,755.14`** (`7.91 / 33.59`) | **`1,931.06`** (`7.21 / 29.79`) | `97.35` (`9,735`, `36.61 / 98.82`) | `842.36` (`3.95 / 280.75`) | `0` | `177.00` | `313.51` *(PG+MySQL)* |
| **NetScript Raw `pg` Pool** | `9,245.39` (`1.45 / 5.64`) | `2,904.74` (`5.26 / 10.75`) | `2,747.01` (`5.42 / 13.64`) | `1,090.83` (`109,083`, `3.22 / 8.93`) | `1,409.29` (`2.36 / 117.56`) | `0` | `116.00` | `313.51` *(PG+MySQL)* |
| **NestJS TypeORM PG** | `1,460.24` (`8.66 / 42.44`) | `831.72` (`18.43 / 41.32`) | `1,554.67` (`10.09 / 19.50`) | `478.41` (`47,841`, `7.65 / 20.25`) | `915.53` (`3.20 / 406.41`) | `0` | `182.80` | `277.88` |
| **Encore.ts SQLDB PG** | `5,045.55` (`2.68 / 12.40`) | `577.23` (`27.34 / 45.48`) | `971.32` (`15.51 / 29.88`) | `987.17` (`98,717`, `3.59 / 9.37`) | `994.12` (`3.14 / 302.08`) | `0` | `95.54` | `277.08` |
| **Laravel Rust SQLx PG** | `16,107.71` (`0.92 / 2.68`) | `4,390.79` (`3.45 / 8.08`) | `5,723.39` (`2.72 / 6.40`) | `844.13` (`84,413`, `3.89 / 11.78`) | `1,981.77` (`3.61 / 46.81`) | `0` | `10.22` | `113.63` |

**S9 takeaways:**
- **W4 bulk insert bottleneck resolved inside ORM:** Prisma 8's `createAndCount(100 rows)` emits one multi-row `INSERT INTO "public"."chirps" ... VALUES ($1..$400)` without `RETURNING`, delivering **3.99x** Prisma 7's `createMany` (`388.05` vs `97.35` RPS). Dropping to Prisma 8's SQL builder (`tx.sql.public.chirps.insert(rows)`) reaches **407.87 RPS** (`4.19x`), while ORM `createAll` (which triggers `RETURNING` + read-back) drops to **265.94 RPS**. Still, `createAndCount` remains **2.81x behind** `netscript-s9-raw-pg` (`1,090.83 RPS`) and trails NestJS TypeORM (`478.41 RPS`).
- **Severe ORM read regression + memory spike:** PK lookup is **3.32x slower**, 50-row page is **2.35x slower**, JSONB filter is **2.66x slower**, and app peak RAM hits **485.3 MiB** (**2.74x** Prisma 7's `177.0 MiB`).

### 2.2 Phase C 1-vCPU HTTP + PG 18 (`ceiling`, `steady`, Cold Start & Image Footprint)

| Metric (1 App vCPU / PG 18) | Prisma 8 Deno Source | Prisma 8 Compiled AOT | Prisma 7 Deno Source (`netscript-deno-pg`) | Prisma 7 Compiled AOT (`netscript-deno-compiled-pg`) | Encore.ts PG (`encore-ts-pg`) | Laravel Rust PG (`laravel-rust-pg`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`ceiling` Clean Win RPS** *(10s)* | **`323.8`** (`8.20 / 575.83 ms`) | **`363.0`** (`7.16 / 92.35 ms`) | **`919.9`** (`2.79 / 147.53 ms`) | — | `365.5` (`5.41 / 224.71 ms`) | `2,750.8` (`118.78 / 324.84 ms`) |
| **`ceiling` Peak App CPU / RAM** | `103.19%` / **`787.2 MiB`** | `103.11%` / **`765.2 MiB`** | `102.89%` / `656.4 MiB` | — | `103.53%` / `315.6 MiB` | `103.08%` / `115.7 MiB` |
| **`ceiling` Idle App RAM** | `212.3 MiB` | `177.6 MiB` | `153.1 MiB` | — | `17.11 MiB` | `6.59 MiB` |
| **`ramp` Reference** *(20m, baseline)* | *(not run)* | *(not run)* | `1,258.6` (`645.0 MiB` peak) | `1,042.4` (`299.6 MiB` peak) | `609.9` (`329.3 MiB` peak) | — |
| **`steady` 50 RPS (p50 / p99 ms)** | `3.57 / 12.09` *(win `3.78 / 13.33`)* | — | `2.50 / 6.81` *(win)* | `2.68 / 6.37` *(win)* | `3.73 / 11.24` *(win)* | `1.42 / 4.17` *(win)* |
| **`steady` Peak / Idle RAM** | `442.3 / 224.2 MiB` | — | `314.2 / 151.5 MiB` | `145.2 / 69.55 MiB` | `61.1 / 16.18 MiB` | `8.81 / 6.64 MiB` |
| **Cold Start `totalMs` p50 / p95 / p99** | `1,724 / 2,060 / 2,132` *(15t)* | `978 / 1,198 / 1,220` *(15t)* | `813 / 1,128 / 1,216` *(30t)* | `327 / 485 / 565` *(30t)* | `170` p50 *(baseline)* | `132` p50 *(baseline)* |
| **Cold Start `afterDockerRun` p50** | `1,578 ms` | `814 ms` | `681 ms` | `200 ms` | — | — |
| **Container Image Size** | **`748.04 MB`** | **`269.62 MB`** | `624.86 MB` | `189.13 MB` | `271.60 MB` | `117.21 MB` |

**Why did 1-vCPU HTTP+PG collapse to `~500 RPS` plateau (`323.8 / 363.0` clean)?**
- Postgres 18 barely worked (`39.87%` / `37.61%` of `400%` CPU); `chirper-proxy` (`13.67%`) and `k6` (`41.63%` pre-knee) passed sanity gates cleanly, while the single app vCPU pinned at `103.19%` and V8 heap climbed to `787.2 MiB`.
- Pure-JS query-plan compilation (`db.orm...` + `db.toSql(...)` with no DB I/O) ran at `11,858–11,916 ops/sec` (`0.084 ms/call`), proving query construction is **not** the culprit.
- Direct inspection of `@prisma/orm-family-sql/dist/orm-client.mjs` (lines `2877–2926`, `2993`) locates the hot-path bottleneck: every `.include('author')` triggers a per-parent `await decodeIncludePayload(...)` -> `await decoder.decode(row)` -> sequential `for (const operation of operations) await operation.decode(row[operation.key])` microtask chain inside nested `async function*` `AsyncIterableResult` generators. On a 50-row feed page, that performs **200+ sequential promise hops** solely to decode included relations, saturating 1 V8 core far earlier than Prisma 7 (`919.9` ceiling / `1,258.6` ramp) or Encore (`365.5` ceiling).

---

## 3. DX, Type-Checking & Runtime Findings

### Incremental `deno check` Latency (10 Single-Line Edit Trials)

| Target | `p50` | `p95` | `min` | `max` | `mean` | vs NetScript Prisma 7 (`930.3 ms`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **NetScript Prisma 7 (`services/chirps/src/main.mysql.ts`)** | `930.3 ms` | `1,006.9 ms` | `884.2 ms` | `1,048.7 ms` | `937.3 ms` | `1.00x` |
| **Prisma 8 Minimal PSL Emitted (`probe/psl-queries.ts`)** | `924.0 ms` | `1,087.6 ms` | `884.6 ms` | `1,253.4 ms` | `978.9 ms` | `0.99x` |
| **Prisma 8 Minimal TS No-Emit (`probe/ts/contract.ts`, `isolatedDecl=false`)** | `1,448.7 ms` | `1,707.8 ms` | `1,374.9 ms` | `2,230.1 ms` | `1,586.6 ms` | `1.56x` |
| **Prisma 8 S9 Service (runtime-clean `deno.json`)** | `1,973.7 ms` | `2,082.0 ms` | `1,791.7 ms` | `2,183.5 ms` | `1,981.0 ms` | `2.12x` |
| **Prisma 8 S9 Service (with `prisma/config` in `deno.json`)** | `2,108.9 ms` | `2,652.8 ms` | `1,961.4 ms` | `3,074.5 ms` | `2,243.1 ms` | `2.27x` |
| **Prisma 8 Chirper HTTP+PG Service (`http-pg-app/src/main.ts`)** | **`2,213.3 ms`** | **`2,720.9 ms`** | `2,095.6 ms` | `2,962.4 ms` | `2,328.9 ms` | **`2.38x`** |

### Concrete Authoring, Deno & Bundling Sharp Edges Observed
1. **No Deno patching or vendoring needed (major win over Prisma 7):** Both `deno run`, `deno check`, `deno compile`, and `deno run -A node_modules/prisma/dist/prisma.js contract emit` execute cleanly on Deno `2.9.8` with zero text patches (`patch-prisma-client.ts` deleted). Note: running `deno bundle` -> `deno compile` across `/tmp` hung until OOM-killed (`173m`), whereas direct `deno compile -A src/server.ts` succeeded in seconds (`159 MB` minimal, `269.6 MB` final Docker image).
2. **Emitted `contract.d.ts` vs TS-builder `contract.ts` (`--isolatedDeclarations`):** Emitted `contract.d.ts` + `contract.json` passes `strict: true` + `isolatedDeclarations: true` cleanly and emits byte-for-byte deterministic SHA-256 outputs. Direct no-emit `export const contract = defineContract(...)` **fails `isolatedDeclarations: true`** with `TS9010` and `TS2883` (the inferred contract type leaks unexported `@prisma/orm-framework`, `@prisma/orm-family-sql`, `@prisma/orm-target-postgres`, and `temporal-spec` symbols).
3. **`@prisma/orm-toolchain` peer pull & `CLI.SECOND_PACKAGE_COPY`:** `@prisma/orm-postgres` lists `@prisma/orm-toolchain` in `peerDependencies`, inflating runtime `node_modules` inside `deno compile` to `75.62 MB` (and compiled container size to `269.6 MB` vs Prisma 7's `189.1 MB`). Adding `prisma/config` to `deno.json` pulls 527+ CLI/cloud packages (`@distilled.cloud/aws`, `@alchemy.run/prisma`, `@typescript/native-preview`, `effect`). Moreover, running `npm:prisma contract emit` in a nested directory that also has a parent `node_modules` aborts with `CLI.SECOND_PACKAGE_COPY`.
4. **Deno `minimumDependencyAge` default blocks fresh RCs:** `rc.27` / `rc.38` / `@prisma/composer@0.41.1` fail `deno check` unless excluded in `deno.json` or passed `--minimum-dependency-age=0`.
5. **SQL surface ergonomics & gaps:**
   - **Wins:** Native `.forUpdate()`, `.forNoKeyUpdate()`, `.forShare()`, `.forKeyShare()` (`{ nowait, skipLocked }`) work inside `db.transaction` (`0` lost updates); `db.toSql(plan)` prints exact parameterized SQL offline; `DateTime` now defaults back to `Date` (no `Temporal` polyfill needed unless requested).
   - **Gaps:** `pg/jsonb@1` has only `equality` traits (no ORM JSONB containment `@>` / `->>` operators; requires `fns.raw\`...\`.returns('pg/bool@1')`); `db.sql` **lacks CTEs (`WITH`), window functions (`OVER`), `UNION`/`INTERSECT`/`EXCEPT`**, and `db.$transaction([...])` batching (forcing raw SQL via ``db.raw.sql`...`.returnsRow({...}).build()``); `AsyncIterableResult` is a `PromiseLike` (not a `Promise`), requiring `.toArray()` when passed to `Promise`-typed adapters (`@netscript/service`'s `Database.$queryRaw`).

---

## 4. RFC 0006 (`#313`) Kill-Criteria Audit & RC Churn

| RFC 0006 `#313` Criterion | Status | Observed Evidence |
| :--- | :---: | :--- |
| Deno requires vendoring or text patching | **PASS** | Zero patching/vendoring needed for runtime, `contract emit`, or `deno compile`. |
| Public packages pass `isolatedDeclarations` / no private imports | **CONDITIONAL FAIL** | Passes only via emitted `contract.d.ts`; direct TS-builder `contract.ts` fails `TS9010` + `TS2883`. |
| Native TS inference / `deno check` overhead bounded | **FAIL** | Chirper NetScript `deno check` slowed **2.38x** (`2,213.3` vs `930.3 ms` p50). |
| Deterministic canonical `contract emit` | **PASS** | Repeated `prisma contract emit` runs produced identical SHA-256 digests (`contract.json` & `contract.d.ts`). |
| PG 18 ergonomics (`FOR UPDATE`, JSONB, CTE, bulk insert) | **PARTIAL** | `.forUpdate()` & `createAndCount` pass; JSONB containment needs `fns.raw`; `db.sql` still lacks CTEs, window functions, set ops. |
| Real PG 18 performance & footprint vs Prisma 7 | **FAIL** | **-64.8%** `ceiling` RPS (`323.8` vs `919.9`), **-57% to -70%** S9 ORM reads, **+174%** S9 peak RAM (`485.3 MiB`), **2.12x–2.99x** slower cold starts. |
| Upstream RC stability & migration path (`rc.1 -> rc.38`) | **FAIL** | **526 documented breaking/upgrade items** across 26 RC transitions (`rc.14->15`: 54, `rc.18->19`: 82, `rc.24->25`: 64, `rc.25->26`: 51) breaking `contract.json` format, `prisma.config.ts`, `contract.d.ts`, and `prisma.signatures`; CLI (`rc.38`) is ahead of runtime (`rc.27`). |

**MySQL note (`#313` vs `#2736`):** When `#313` was drafted against `rc.1`/`rc.8`, `@prisma/orm-mysql` did not exist on npm, so `#313` proposed dropping Prisma MySQL (`db.target.unsupported`). Upstream has since published `@prisma/orm-mysql` (`8.0.0-rc.27`, `latest: rc.25`, `next: rc.28`), making `#313`'s MySQL removal less forced while reinforcing that NetScript should not break MySQL users for an unready RC. Meanwhile, `#2736` (`@netscript/prisma-adapter-mysql` pool/`rowsAsArray`/CTE + `PostgresAdapter`) gives NetScript immediate performance wins on Prisma 7 (`7,397` PK RPS already beats Prisma 8 by `3.32x`) without rewriting `packages/database`.

---

## 5. Recommendation (`#313` and `#2736`)

**`WAIT` — Do NOT switch NetScript from Prisma 7 to Prisma 8 under `#313` on `8.0.0-rc.27`/`rc.38`.**

1. **Keep `#313` in research/hold until Prisma 8 reaches GA**, `@prisma/orm-postgres` fixes its per-row `async decodeIncludePayload` / `AsyncIterableResult` CPU and heap overhead (`>3x` gap on reads), and `@prisma/orm-toolchain` splits out of runtime `peerDependencies` (slimming compiled images from `270 MB` back toward `<190 MB`).
2. **Execute `#2736` on the Prisma 7 line for NetScript `0.0.11`:** Fix `PostgresAdapter` `poolSize`/`adapterName` wiring, finish `@netscript/prisma-adapter-mysql` (`allowPublicKeyRetrieval`, pool reuse, `rowsAsArray`, CTEs), and route bulk inserts (`>50` rows) or hot JSONB/CTE paths through a thin typed raw-`pg`/`mysql2` repository seam (`netscript-s9-raw-pg` hits `9,245` PK RPS and `1,091` 100-row bulk RPS at `116 MiB` RAM).
3. **Re-benchmark Prisma 8 at GA** (`8.0.0` stable) using this spike harness (`extended/spikes/prisma8/bench/`) as the regression gate before reconsidering `#313` adoption.
