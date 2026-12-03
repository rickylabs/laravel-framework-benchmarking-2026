# Spike Lane 2 Report: MikroORM v7.2.13 (`mikroorm`) vs Prisma 7 in NetScript

**Date:** 2026-12-03  
**Verdict:** **Skip** (do not replace Prisma 7/8 with MikroORM v7 for RFC 0006 / `#313` or `#2736`)  
**Scope:** Evaluate `@mikro-orm/core@7.2.13`, `@mikro-orm/postgresql@7.2.13`, `@mikro-orm/mysql@7.2.13`, and `@mikro-orm/sql@7.2.13` on Deno `2.9.8` across PostgreSQL `18` and MySQL `8.4`, measuring Deno/TS DX (`isolatedDeclarations`, `deno check`, `deno compile`), Track S9 ORM/DB hot paths in both Standard Unit-of-Work (`uow`) and Lean QueryBuilder (`lean`) modes, 30-trial cold starts, and 1-vCPU Phase C HTTP+DB throughput.

> **Local reference note:** RFC 0006 tracking issue `#313` was verified in `/home/agent/projects/netscript/repo/rfcs/0006-database-architecture.md`. Issue `#2736` did not appear in the local workspace snapshots (`rfcs/`, `packages/database/`, `.llm/`, or `extended/subsystems/wave1/`), so `#2736` is referenced below strictly as part of the lane decision gate without guessing unverified issue text.

---

## 1. Environment & Tested Versions

| Component | Version / Image | Notes |
| --- | --- | --- |
| Deno runtime | `deno 2.9.8` (`x86_64-unknown-linux-gnu`) | `strict: true`, `isolatedDeclarations: true` |
| MikroORM | `@mikro-orm/{core,postgresql,mysql,sql}@7.2.13` | Zero-decorator `defineEntity` + `EntitySchema<T>` |
| SQL query builder | `kysely@0.29.9` | Bundled by `@mikro-orm/sql@7.2.13` (v7 replaced Knex) |
| DB drivers | `pg@8.23.1`, `mysql2@3.24.6` | Pure ESM/JS stack, zero native/WASM Prisma engines |
| NetScript HTTP/RPC | `@netscript/{contracts,logger,service}@0.0.10`, `@orpc/server@1.17.3`, `zod@4.6.7` | Same Phase C Chirper v1 oRPC + Zod 4 contract |
| Databases | `postgres:18` (`max_connections=250`), `mysql:8.4` | Remote DinD (`DOCKER_HOST=tcp://framework-bench-dind:2375`) |
| Spike harness & sources | `/home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/mikroorm/` | Results: `/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/mikroorm/summary.json` |

---

## 2. Deno 2.9.8 DX, `isolatedDeclarations`, `deno check`, and `deno compile`

### 2.1 Compatibility & Build Mechanics
- **No experimental decorators or Node CJS shims needed:** `@mikro-orm/*@7.2.13` imports and executes as pure ESM on Deno `2.9.8` with `kysely@0.29.9`, `pg@8.23.1`, and `mysql2@3.24.6`.
- **`deno compile` trap (`nodeModulesDir: "auto"`):** Running `deno compile` inside a workspace with `nodeModulesDir: "auto"` stalls/OOMs unless decoupled from `node_modules/`. Using a temporary `nodeModulesDir: "none"` config with `deno bundle --platform=deno --minify` followed by `deno compile --no-config --no-lock --no-check --exclude-unused-npm --v8-flags=--max-old-space-size=1024` (in `scripts/build-compiled.ts`) produces clean, engine-isolated AOT binaries:
  - PG binary (`spike-mikroorm-pg`): `5,299,968 B` bundle (`1,246.0 ms`) -> `110,295,216 B` binary (`1,423.0 ms`), `185.16 MB` (`176.58 MiB`) image.
  - MySQL binary (`spike-mikroorm-mysql`): `6,231,446 B` bundle (`1,147.4 ms`) -> `111,226,688 B` binary (`763.4 ms`), `186.09 MB` (`177.47 MiB`) image.
  - Dual-binary S9 image (`spike-mikroorm-s9`): `296.39 MB` (`282.66 MiB`).

### 2.2 `isolatedDeclarations: true` Ergonomics
- Unannotated `export const Probe = defineEntity({ name: 'Probe', properties: { id: p.integer().primary() } });` **fails** `deno check` (7 errors):
  - `TS9010`: `Variable must have an explicit type annotation with --isolatedDeclarations.`
  - `TS9027`: `Add a type annotation to the variable Probe.`
  - Six `TS2883` non-portable inferred type errors referencing internal `@mikro-orm/core` types (`EmptyOptions`, `EntityCtor`, `EntitySchemaWithMeta`, `InferEntityFromProperties`, `PropertyOptions`, `UniversalPropertyOptionsBuilder`).
- Adding explicit `EntitySchema<T>` annotations (`export const AuthorS9: EntitySchema<AuthorS9Entity> = defineEntity(...)`) satisfies `isolatedDeclarations: true` with zero casts, **but defeats `defineEntity`'s main selling point** (inferred schema-to-TS types) by forcing duplicate `interface FooEntity` + `EntitySchema<FooEntity>` declarations.

### 2.3 Type-Check Latency (10-iteration Single-Edit Loop)

Measured inside a warm 4-vCPU `denoland/deno:2.9.8` container with `--no-lock --unstable-kv` after editing `src/server.ts`:

| Target / Stack | Command | Trials | p50 (ms) | p95 (ms) | Min–Max (ms) | vs Prisma 7 p50 |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| **NetScript Prisma 7** (`netscript-deno`) | `deno check` | — | **930.3** | **1,006.9** | — | `1.00x` |
| **MikroORM v7 (PG entry)** | `deno check ... src/entry-pg.ts` | 10 | **1,601.5** | **1,865.7** | 1,519.9–1,978.1 | `1.72x` slower |
| **MikroORM v7 (MySQL entry)** | `deno check ... src/entry-mysql.ts` | 10 | **1,582.0** | **1,730.1** | 1,408.8–1,769.1 | `1.70x` slower |
| **MikroORM v7 (11-file workspace)** | `deno check ... src/*.ts` | 10 | **1,455.5** | **1,692.2** | 1,362.6–1,740.2 | `1.56x` slower |

MikroORM v7's heavily recursive generic types across `defineEntity`, `EntityManager`, and `QueryBuilder` increase single-file edit-check turnaround by **~650–670 ms (`+70–72%`)** on entrypoints compared to generated Prisma 7 types.

---

## 3. Track S9 Microbenchmark Matrix (PG 18 & MySQL 8.4)

Executed with `runS9` from `extended/subsystems/wave1/harness/s9-driver.ts` (`--cpus=2.0` app, `c=16` for PK/Page/JSONB/Lock, `c=4` for 100-row Bulk, 5,000 ms per op). All 4 MikroORM targets passed every correctness check (`pkOk`, `pageOk`, `jsonbOk`, `bulkOk`, `lockLostUpdates: 0`, `errors: 0`).

### 3.1 PostgreSQL 18 (`postgres:18`)

| Target | Mode | PK RPS (p50/p99 ms) | Page 50+COUNT RPS (p50/p99 ms) | JSONB Filter RPS (p50/p99 ms) | Bulk 100 RPS (rows/s, p99 ms) | 16-way Lock RPS (p50/p99 ms) | Idle / Peak App / Whole RAM (MiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **MikroORM v7 UoW** | `em.fork()` + entities | 2,334.40 (5.71 / 21.55) | 828.54 (17.48 / 53.11) | 770.39 (18.54 / 65.69) | 652.40 (65,240, 28.16) | 740.64 (5.24 / 226.29) | 31.09 / 149.20 / 309.50 |
| **MikroORM v7 Lean** | `em.qb()` raw POJO | 4,789.26 (2.65 / 10.90) | 1,930.98 (6.92 / 31.11) | 2,143.71 (6.12 / 28.17) | 633.92 (63,392, 29.52) | 812.27 (6.17 / 158.91) | 32.81 / 138.60 / 294.30 |
| **NetScript Prisma 7** | `wave1` baseline | 7,397.57 (1.71 / 7.77) | 1,755.14 (7.91 / 33.59) | 1,931.06 (7.21 / 29.79) | 97.35 (9,735, 98.82) | 842.36 (3.95 / 280.75) | — / 177.00 / 263.34 |
| **NetScript Raw PG** | `wave1` baseline | 9,245.39 (1.45 / 5.64) | 2,904.74 (5.26 / 10.75) | 2,747.01 (5.42 / 13.64) | 1,090.83 (109,083, 8.93) | 1,409.29 (2.36 / 117.56) | — / 116.00 / 300.40 |
| **NestJS TypeORM** | `wave1` baseline | 1,460.24 (8.66 / 42.44) | 831.72 (18.43 / 41.32) | 1,554.67 (10.09 / 19.50) | 478.41 (47,841, 20.25) | 915.53 (3.20 / 406.41) | — / 182.80 / 303.30 |
| **Encore SQLDB** | `wave1` baseline | 5,045.55 (2.68 / 12.40) | 577.23 (27.34 / 45.48) | 971.32 (15.51 / 29.88) | 987.17 (98,717, 9.37) | 994.12 (3.14 / 302.08) | — / 95.54 / 292.79 |
| **Laravel Rust SQLx** | `wave1` baseline | 16,107.71 (0.92 / 2.68) | 4,390.79 (3.45 / 8.08) | 5,723.39 (2.72 / 6.40) | 844.13 (84,413, 11.78) | 1,981.77 (3.61 / 46.81) | — / 10.22 / 168.30 |

### 3.2 MySQL 8.4 (`mysql:8.4`)

| Target | Mode | PK RPS (p50/p99 ms) | Page 50+COUNT RPS (p50/p99 ms) | JSONB Filter RPS (p50/p99 ms) | Bulk 100 RPS (rows/s, p99 ms) | 16-way Lock RPS (p50/p99 ms) | Idle / Peak App / Whole RAM (MiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **MikroORM v7 UoW** | `em.fork()` + entities | 2,124.30 (6.29 / 23.11) | 898.68 (16.40 / 39.00) | 1,083.99 (13.85 / 34.60) | 588.28 (58,828, 24.92) | 490.55 (29.43 / 78.05) | 36.87 / 169.10 / 754.30 |
| **MikroORM v7 Lean** | `em.qb()` raw POJO | 5,014.27 (2.69 / 9.57) | 1,834.28 (8.05 / 18.56) | 1,857.86 (8.11 / 19.07) | 468.71 (46,871, 21.53) | 460.16 (33.20 / 61.19) | 36.61 / 155.60 / 701.90 |
| **NetScript Prisma 7** | `wave1` baseline | 7,430.56 (1.64 / 8.52) | 1,755.30 (7.50 / 31.84) | 1,988.77 (6.98 / 24.53) | 105.38 (10,538, 81.41) | 401.39 (38.42 / 66.36) | — / 229.80 / 733.20 |
| **NetScript Raw MySQL** | `wave1` baseline | 9,692.37 (1.18 / 11.60) | 3,383.26 (3.67 / 25.95) | 4,008.38 (2.94 / 21.31) | 1,020.30 (102,030, 9.44) | 834.70 (17.98 / 34.87) | — / 168.30 / 755.50 |
| **NestJS TypeORM** | `wave1` baseline | 1,441.03 (8.67 / 46.68) | 1,298.58 (11.58 / 27.61) | 2,344.74 (6.46 / 14.23) | 506.37 (50,637, 29.46) | 708.24 (21.22 / 47.34) | — / 187.10 / 718.80 |
| **Encore MySQL** | `wave1` baseline | 6,558.33 (1.93 / 10.14) | 1,296.41 (11.63 / 26.45) | 2,381.07 (5.96 / 17.26) | 922.96 (92,296, 9.77) | 899.30 (16.88 / 33.91) | — / 121.90 / 708.70 |
| **Laravel Rust SQLx** | `wave1` baseline | 13,303.97 (1.10 / 2.94) | 4,610.34 (3.31 / 6.77) | 7,188.95 (2.07 / 4.47) | 1,130.61 (113,061, 7.77) | 786.83 (18.98 / 35.56) | — / 10.79 / 612.69 |

### 3.3 S9 Takeaways
1. **Standard UoW (`em.fork()` + hydration) pays a severe hot-path tax:** PK lookups drop **3.17x on PG** (2,334 vs 7,398) and **3.50x on MySQL** (2,124 vs 7,431) compared to Prisma 7, and 50-row `page` / `jsonb` queries drop **1.83x–2.51x**. UoW edges past NestJS TypeORM on PK (2.1k–2.3k vs 1.44k–1.46k) while remaining far behind Prisma 7 and Raw SQL.
2. **Even Lean `em.qb()` loses PK lookups to Prisma 7 by 32.5–35.3%:** `4,789` PG / `5,014` MySQL vs Prisma 7's `7,398` / `7,431` (and Raw's `9,245` / `9,692`). Per-request `orm.em.fork()` + Kysely AST construction costs more CPU than Prisma 7's single-row query path.
3. **Where MikroORM wins vs Prisma 7 in S9:**
   - **100-row bulk insert:** `insertMany` hits **652.4 RPS (65,240 rows/s) PG** and **588.3 RPS (58,828 rows/s) MySQL** — **6.70x / 5.58x faster than Prisma 7** (`97.35` / `105.38`), though still behind Raw PG/MySQL (`1,091` / `1,020`).
   - **Lean 50-row page + JSONB:** Lean `qb().execute(..., false)` beats Prisma 7 by **+10.0% / +11.0% on PG** and **+4.5% on MySQL `page`**, and lowers peak app RAM by **21.7% (PG)** and **32.3% (MySQL)** (`138.6 / 155.6 MiB` vs Prisma 7 `177.0 / 229.8 MiB`).
   - **Contended MySQL lock:** Both UoW (`490.55`) and Lean (`460.16`) modestly edge out Prisma 7 MySQL (`401.39`), with `0` lost increments on both engines.

---

## 4. 1-vCPU Phase C HTTP+DB Throughput, RAM & Cold Start

All Phase C targets run under `--cpus=1.0 --cpuset-cpus=2` behind `chirper-proxy:latest` (`gzip` + `Vary: Accept-Encoding`) serving the Chirper v1 oRPC + Zod 4 contract (`80%` 50-row paginated feed + `20%` detail).

### 4.1 Cold Start (30 Trials) & Image Size

| Stack | DB | Image (MB) | Cold p50 (ms) | Cold p95 (ms) | Cold p99 (ms) | Warm `/up` p50 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **NetScript MikroORM v7** | Postgres 18 | **185.16** | **380.5** | **501.7** | **613.9** | 0.8 |
| **NetScript MikroORM v7** | MySQL 8.4 | **186.09** | **432.8** | **514.5** | **555.7** | 0.9 |
| NetScript Prisma 7 Compiled | Postgres 18 | 189.13 | 327.0 | 485.0 | 565.0 | 1.0 |
| NetScript Prisma 7 Compiled | MySQL 8.4 | 190.03 | 362.0 | 610.0 | 683.0 | 1.0 |
| NetScript Prisma 7 Source | Postgres 18 | 624.86 | 813.0 | 1,128.0 | 1,216.0 | 1.0 |
| NetScript Prisma 7 Source | MySQL 8.4 | 622.66 | 780.0 | 1,095.0 | 1,190.0 | 1.0 |
| Encore TS | Postgres 18 | 271.60 | 170.0 | 245.0 | 390.0 | 0.0 |
| NestJS | MySQL 8.4 | 284.44 | 1,146.0 | 1,349.0 | 1,607.0 | 2.0 |
| Laravel Rust | Postgres 18 | 117.21 | 132.0 | 148.0 | 271.0 | 0.0 |

Compiled MikroORM v7 cuts image size by **3.37x** and cold start p50 by **2.1x** vs source Deno+Prisma (`380.5 / 432.8 ms` vs `813 / 780 ms`), while trailing Prisma AOT compiled by **~53–71 ms** due to `MikroORM.init()` metadata construction on startup.

### 4.2 1-vCPU Phase C Throughput & Memory

> **Profile note:** All four `mikroorm-{pg,mysql}-{uow,lean}` variants completed the 3-minute `ceiling` (`100 -> 10,000 RPS`) run. Because `ceiling` jumps by `+550 RPS` per 10s window (`w0: 100->650`, `w1: 650->1200`), any stack whose 1-vCPU saturation knee sits in `450–850 RPS` triggers its first check failure in `w1`, capping `winningWindow` to `w0`. To eliminate that step artifact against NetScript's `ramp` baseline (`50 -> 3,000 RPS` over 20m, `+24.6 RPS/window`), `mikroorm-pg-lean` also ran a full 20-minute `ramp`.

| App / Variant | DB | Profile | Trials | Winning RPS | p50 / p95 / p99 (ms) | Idle App RAM (MiB) | Peak App RAM (MiB) |
| --- | --- | --- | ---: | ---: | --- | ---: | ---: |
| **MikroORM PG `lean`** | Postgres | **`ramp`** | 1 | **808.8** | **4.61 / 89.25 / 110.62** | **36.51** | **257.70** |
| **NetScript Prisma 7 Source** | Postgres | `ramp` | 1 | **1,258.6** | 3.33 / 45.12 / 63.19 | 152.10 | 645.00 |
| **NetScript Prisma 7 Compiled** | Postgres | `ramp` | 1 | **1,042.4** | 1.92 / 18.19 / 29.33 | 68.63 | 299.60 |
| Encore TS PG | Postgres | `ramp` | 1 | 609.9 | 1,245.16 / 1,458.60 / 1,472.36 | 16.71 | 329.30 |
| NetScript Prisma 7 Source | MySQL | `ramp` | 1 | **1,174.7** | 4.29 / 44.27 / 67.56 | 175.30 | 670.30 |
| NetScript Prisma 7 Compiled | MySQL | `ramp` | 1 | **1,122.0** | 5.70 / 73.19 / 97.81 | 94.76 | 357.90 |
| NestJS (TypeORM) | MySQL | `ramp` | 1 | 1,318.1 | 140.91 / 217.26 / 240.60 | 58.89 | 268.00 |
| **MikroORM PG `uow`** | Postgres | `ceiling` | 1 | 341.3 (`w1` sat ~454) | 11.56 / 146.44 / 385.74 | 37.63 | 298.80 |
| **MikroORM PG `lean`** | Postgres | `ceiling` | 1 | 352.2 (`w1` sat ~539) | 9.97 / 277.57 / 306.72 | 35.20 | 255.00 |
| **MikroORM MySQL `uow`** | MySQL | `ceiling` | 1 | 345.1 (`w2` sat ~536) | 8.20 / 254.47 / 318.54 | 42.52 | 310.00 |
| **MikroORM MySQL `lean`** | MySQL | `ceiling` | 1 | 368.6 (`w1` sat ~700) | 5.29 / 22.34 / 48.25 | 41.33 | 272.40 |
| **NetScript Prisma 7 Source** | Postgres | `ceiling` | 3 | **919.9** | 2.79 / 109.13 / 147.53 | 153.10 | 656.40 |
| Encore TS PG | Postgres | `ceiling` | 3 | 365.5 | 5.41 / 163.96 / 224.71 | 17.11 | 315.60 |

**Why MikroORM `lean` still trails Prisma 7 on 1-vCPU Chirper (`808.8` vs `1,258.6` / `1,042.4` RPS):**
- In `ramp`, `mikroorm-pg-lean` hits **105.26% CPU** around window 48 (`808.8 RPS`), `-35.7%` vs Prisma 7 Source (`1,258.6 RPS`) and `-22.4%` vs Prisma 7 Compiled PG (`1,042.4 RPS`).
- Even bypassing UoW hydration with `em.qb().execute(..., false)`, every request still runs `orm.em.fork()`, rebuilds two Kysely SQL ASTs uncached (`getCount()` + joined page query), and allocates `4 x 50 = 200` `Date`/regex conversions (`normalizeIsoTimestamp`) because MikroORM overrides PG/MySQL date parsing to strings in raw mode.
- **Memory & footprint advantage:** MikroORM AOT uses **36.51 MiB idle / 257.70 MiB peak RAM** (`-46.8%` idle / `-14.0%` peak vs Prisma Compiled PG `68.63 / 299.60 MiB`, and `-76.0%` / `-60.0%` vs Prisma Source `152.10 / 645.00 MiB`).

---

## 5. Correctness, Architecture & RFC 0006 (`#313`) Fit

### 5.1 Identity Map & `disableIdentityMap` Pitfalls in Async Services
Inspecting `@mikro-orm/core@7.2.13/EntityManager.js` exposed two structural hazards for async HTTP/worker services:
1. **Shared root `em` vs mandatory `em.fork()`:** `getContext()` throws `ValidationError.cannotUseGlobalContext()` when `allowGlobalContext: false`. Turning `allowGlobalContext: true` or reusing a single long-lived `em` across concurrent requests leaks Identity Map entries indefinitely and mixes entity state/dirty tracking across overlapping `flush()` calls. Every request must either allocate `orm.em.fork()` or wrap handlers in `RequestContext.create()`.
2. **`disableIdentityMap: true` is NOT a zero-UoW fast path:** Lines `113–120` and `842–849` of `EntityManager.js` reveal that `em.find(..., { disableIdentityMap: true })` and `em.findOne(..., { disableIdentityMap: true })` still execute `const fork = em.fork({ keepTransactionContext: true })`, hydrate managed entities into that temporary Identity Map, and call `fork.clear()` afterward. Only `em.qb().execute(..., false)` avoids UoW hydration.
3. **Raw QueryBuilder date-parser trap (caught live during Phase C preflight):**
   - `@mikro-orm/sql@7.2.13/dialects/postgresql/typeOverrides.js` forces Postgres OIDs `[1082, 1114, 1184, 1186]` (`date`, `timestamp`, `timestamptz`, `interval`) to **raw strings** (`str => str`, returning e.g. `"2026-01-01 00:00:00+00"`), and `@mikro-orm/mysql@7.2.13/MySqlConnection.js` sets `ret.dateStrings = true` (`"2026-01-01 00:00:00.000"`).
   - Inside UoW (`em.find*`), MikroORM's `DateType` converts these back to JS `Date` objects. Inside Lean `em.qb().execute(..., false)`, `DateType` is bypassed and those raw SQL strings leak straight into DTO mappers — failing Zod 4 `z.string().datetime()` with HTTP 500 on PG (`+00` lacks `:00` and has a space instead of `T`) until manually normalized.

### 5.2 `SchemaGenerator` vs RFC 0006 Multi-Schema Plugin Spaces (`#313`)
Inspecting `@mikro-orm/sql@7.2.13/schema/SqlSchemaGenerator.js` (`prepareSchemaForComparison`, `isTableSkipped`) highlights a fundamental mismatch with RFC 0006:
- **Global single-graph diff with destructive default:** `SchemaGenerator.update()` defaults to `safe: false, dropTables: true`. Unless `skipTables` regexes or `safe: true` are maintained manually, updating from one entity registry **emits `DROP TABLE` for tables owned by other plugins/modules** in the same database/schema.
- **No per-`SpaceId` ownership, lineage, or stale-plan guards:** RFC 0006 (`#313`) requires per-space logical ownership (`SpaceId`: `'app'`, `'plugin:@netscript/plugin-auth'`), immutable `ContractSnapshotId` + `ManifestDigest` bindings, provider-neutral plan/apply state machines (`PlanId`, `db.plan.stale`, `db.artifact.stale`, `db.plan.expired`, `db.plan.revoked`), and tombstone tracking across cross-space composition. MikroORM's `SchemaGenerator` only filters by a single `options.schema` string (whose semantics differ between PG namespaces and MySQL databases) and `skipTables` ignore lists.
- **Dialect leakage in entity definitions:** Defining a Postgres GIN index (`indexes: [{ properties: ['attributes'], type: 'gin' }]`) on a shared entity schema causes MySQL DDL generation to emit invalid `alter table chirps add index chirps_attributes_gin (attributes);` — requiring explicit engine-branched schemas (`getS9Entities(engine)` in `src/entities.s9.ts`).

### 5.3 AI / Developer DX Summary
- **Strengths:** Pure TypeScript/ESM execution (`deno compile` cleanly drops Node binary/WASM dependencies), strong out-of-the-box bulk inserts (`insertMany` 6x faster than Prisma 7), and low memory footprint (`31–42 MiB` idle, `255–258 MiB` peak).
- **Friction points:** Dual `interface` + `EntitySchema<T>` boilerplate to pass `--isolatedDeclarations`, `1.7x` slower `deno check` edit loops, subtle split between `em.find()` (slow UoW even with `disableIdentityMap: true`) and `em.qb().execute(..., false)` (fast, but leaks raw DB date/JSON string quirks and loses `populate` ergonomics).

---

## 6. Verdict: **Skip** (for `#313` and `#2736`)

**Recommendation:** **Skip** MikroORM v7 as a replacement for NetScript's Prisma 7/8 database strategy under RFC 0006 (`#313`) and `#2736`.

**Why:**
1. **Hot-path regression on NetScript's primary HTTP+DB & S9 workloads:** On 1-vCPU Chirper (`ramp`), MikroORM v7's fastest lean QueryBuilder path reaches **808.8 RPS**, trailing Prisma 7 Source (**1,258.6 RPS**, `-35.7%`) and Prisma 7 Compiled (**1,042.4 RPS**, `-22.4%`). In Track S9, Standard UoW drops **3.17x–3.50x** on PK lookups, and even Lean `qb()` trails Prisma 7 PK throughput by **32–35%**.
2. **Type-check DX regression:** Single-file edit `deno check` jumps from **930.3 ms** (Prisma 7) to **1,582–1,602 ms** (`1.7x` slower), while `--isolatedDeclarations` forces redundant `interface` + `defineEntity` boilerplate (`TS9010` + `TS2883`).
3. **Poor RFC 0006 (`#313`) architectural fit:** MikroORM couples runtime execution to a per-request Identity Map / Unit of Work while `SchemaGenerator` performs global database introspection without `SpaceId` contract isolation, manifest-bound `PlanId` staleness checks, or dialect-agnostic JSON/index portability.
4. **Better targeted alternatives exist without adopting a full UoW ORM:** MikroORM's only clear wins — `~185 MB` image / `~37 MiB` idle RAM and `65k rows/s` bulk inserts — are already achievable inside NetScript without UoW baggage via compiled Prisma (`189 MB`, `1,042 RPS` PG / `1,122 RPS` MySQL) plus targeted raw/Kysely batching (`unnest` / multi-row `INSERT`) where bulk ingest is hot.
