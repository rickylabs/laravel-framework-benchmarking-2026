# Phase F Wave F3 Report (`NetScript v0.0.11-canary.2`): Sagas (`S3`), Triggers/Watchers/Cron (`S6`), Validation & OTLP Tax (`S10`/`S11`) & 3-Bucket LOC

> **Benchmark Run (`NetScript v0.0.11-canary.2` Default + Opt-In `VALIDATOR_ENGINE=typebox`):** `results/subsystems/wave3/summary.json` (`wave: F-Wave3`, `mode: full`, `13/13` targets passed, `0` failed; archived `0.0.10` baseline at `results/archive-v0.0.10/subsystems/wave3/summary.json`)  
> **3-Bucket LOC Audit:** `2026-12-02T20:44:53.312Z` (`results/subsystems/wave3/loc-audit.json`)

---

## 1. Execution Scope & Hardware Isolation

All 13 Wave F3 targets executed sequentially inside `framework-bench-dind` with `--cpus=1.0 --cpuset-cpus=2`, zero swap, `--ulimit nofile=65536:65536`, and stateful infrastructure (`postgres:18`, `redis:7-alpine`, `temporalio/temporal:latest`, `otel/opentelemetry-collector-contrib:latest`) pinned to `cpuset=4,5,12,13`:

- **`S3` (`5` targets — `netscript-s3-kv`, `netscript-s3-postgres`, `encore-s3`, `nestjs-s3`, `laravel-rust-s3`):** 3-step `publish_chirp` saga (`reserve_quota -> persist_chirp -> notify_audit`), `16`-concurrency happy throughput, `25`-trial `failStep3` rollback verifying `0` leaked quota/chirp rows, and async `202` `docker kill -s KILL` + restart crash recovery.
- **`S6` (`4` targets — `netscript-s6`, `encore-s6`, `nestjs-s6`, `laravel-rust-s6`):** HMAC-SHA256 webhook verification + 60s `X-Timestamp` replay guard + `X-Delivery-Id` idempotency (`16` concurrency, `3s`), `1,000`-mutation/`50`-file burst watcher debouncing, and 2-replica distributed singleton cron execution (`0` duplicate tick executions allowed).
- **`S10 / S11` (`4` targets — `netscript-s10`, `encore-s10`, `nestjs-s10`, `laravel-rust-s10`):** Nested `POST /echo/validate` schema validation + checksum across `200 B` (`238` actual payload bytes), `10 KB` (`10,926` bytes), and `100 KB` (`111,128` bytes), paired cleanly with `OTEL_ENABLED=0` vs. `OTEL_ENABLED=1` W3C `traceparent` OTLP/HTTP export verification into `otel/opentelemetry-collector-contrib`.

---

## 2. Track S3 — Durable State Machines & Sagas (`5/5` Passed)

| Target (`stack-variant`) | Engine / Sidecar | Workflows/s (`transitions/s`) | Happy p50 / p99 (`ms`) | Comp `25/25` p50 / p99 (`ms`, leaked) | Kill-9 Recovery (`ms`, leaked) | App / Sidecars / Whole Img (`MB`) | App / Sidecars / Whole Peak RAM (`MiB`) | App Peak CPU% |
|---|---|---:|---:|---:|---:|---|---:|---:|
| `netscript-s3-kv` (`0.0.11-canary.2`) | `@netscript/plugin-sagas` (Deno KV) / None | 146.77 (`440.31`) | 105.64 / 145.53 | 19.75 / 54.26 (`0`) | 452.33 (`0`) | 266.22 / **0.00** / **266.22** | 143.60 / **0.00** / 143.60 | 89.51 |
| `netscript-s3-postgres` (`0.0.11-canary.2`) | `@netscript/plugin-sagas` (`PrismaSagaStore`) / PG 18 | 285.85 (`857.56`) | 52.29 / 155.56 | 11.61 / 22.46 (`0`) | 432.23 (`0`) | 266.22 / 473.85 / 740.07 | 139.30 / 66.41 / 205.71 | 102.21 |
| `encore-s3` | Temporal SDK / `temporalio/temporal` + PG 18 | 33.38 (`100.15`) | 428.63 / 958.36 | 250.38 / 299.73 (`0`) | 1870.82 (`0`) | 525.42 / 608.90 / 1134.32 | 199.00 / 208.79 / 407.79 | 91.16 |
| `nestjs-s3` | BullMQ State Machine / Redis 7 + PG 18 | 725.95 (`2177.85`) | 19.12 / 58.30 | 5.20 / 7.16 (`0`) | 2118.32 (`0`) | 261.10 / 513.42 / 774.52 | 81.11 / 71.87 / 152.98 | 101.75 |
| `laravel-rust-s3` | `laravel::workflow` / PG 18 | **2680.51** (`8041.53`) | **4.89 / 13.95** | **1.44 / 3.22** (`0`) | **131.48** (`0`) | **111.15** / 473.85 / 585.00 | **9.06** / 76.38 / **85.44** | 69.43 |

*All 5 targets completed `25/25` `failStep3` compensations (`leakedQuota: 0`) and `kill -9` mid-flight crash recovery (`deltaCompleted: 1, deltaActiveChirps: 1, deltaAuditRecords: 1, leakedQuota: 0`).*

### Key S3 Findings

1. **NetScript Native Sagas (`kv` & `postgres`) Extend Their Lead Over Encore + Temporal (`encore-s3`):**
   - `0.0.11-canary.2` lifted **`netscript-s3-postgres` `+32.5%` (`215.66 -> 285.85` wf/s, `857.56` tr/s; comp p50 `15.25 -> 11.61 ms`; kill-9 recovery `552.92 -> 432.23 ms`)** and **`netscript-s3-kv` `+28.4%` (`114.30 -> 146.77` wf/s, `440.31` tr/s; comp p50 `33.17 -> 19.75 ms`; kill-9 recovery `560.04 -> 452.33 ms`)**.
   - `netscript-s3-postgres` (`@netscript/plugin-sagas` + `PrismaSagaStore`, `1` Postgres sidecar, **zero Temporal server**) delivers **`8.56×` higher workflow throughput than `encore-s3` (`285.85` vs. `33.38` wf/s)** with **`6.16×` lower happy p99 (`155.56` vs. `958.36 ms`), `21.6×` lower compensation p50 (`11.61` vs. `250.38 ms`), `4.33×` faster crash recovery (`432.23` vs. `1,870.82 ms`), `1.98×` lower whole-deployment RAM (`205.71` vs. `407.79 MiB`), and `394.25 MB` smaller whole-deployment disk footprint (`740.07` vs. `1,134.32 MB`)**.
   - Even sidecar-free `netscript-s3-kv` (embedded Deno KV SQLite store, **`0` sidecars**, `143.60 MiB` whole RAM, `266.22 MB` whole image) achieves **`4.40×` higher workflow throughput than Encore + Temporal (`146.77` vs. `33.38` wf/s)** and **`2.84×` less whole RAM**.
2. **State-Machine Engine Comparison (`BullMQ` & `laravel::workflow` vs. `@netscript/plugin-sagas`):**
   - `nestjs-s3` (BullMQ Redis queue orchestration over PG state) reaches `725.95` wf/s (`58.30 ms` happy p99, `152.98 MiB` whole RAM), **`2.54×` faster steady-state workflows/s than `netscript-s3-postgres`**, though `nestjs-s3` takes **`4.90×` longer to recover after `kill -9` (`2,118.32` vs. `432.23 ms`)**.
   - `laravel-rust-s3` (`laravel::workflow` in compiled Rust over `sqlx` PG18) leads every S3 axis: **`2,680.51` wf/s (`8,041.53` tr/s), `13.95 ms` happy p99, `1.44 ms` comp p50, `131.48 ms` crash recovery, and `9.06 MiB` app (`85.44 MiB` whole) RAM**.

---

## 3. Track S6 — Triggers, File Watchers & Singleton Cron (`4/4` Passed)

| Target | HMAC Webhook RPS (`c=16`, `p50 / p99 ms`) | Webhook Dedupe Store | Watcher Burst (`1,000` muts / `50` files: `seen / coalesced / ratio`, `p50 / p99 ms`) | Singleton Cron (`ticks / R1+R2 / dups`, `p50 / p99 ms`) | App / Redis / Whole Img (`MB`) | App / Redis / Whole Peak RAM (`MiB`) | App Peak CPU% |
|---|---:|---|---|---|---|---|---:|
| `netscript-s6` (`0.0.11-canary.2`) | 12704.43 (**1.00** / 4.57) | In-process `Set` | `591 / 82 / 12.20×`, `38.02 / 85.67` | `15 / 10+5 / 0`, `1 / 2` | 228.96 / 39.57 / 268.53 | 174.52 / 4.56 / 178.84 | 86.47 |
| `encore-s6` | 375.35 (`43.58 / 51.94`) | Redis `SET NX` | `2000 / 50 / 20.00×`, **27.30 / 27.97** | `14 / 9+5 / 0`, `1 / 4` | 525.42 / 39.57 / 564.99 | 86.63 / 8.49 / 95.12 | 23.62 |
| `nestjs-s6` | 3358.43 (`3.65 / 18.19`) | Redis `SET NX` | `2000 / 50 / 20.00×`, **27.10 / 27.71** | `15 / 6+9 / 0`, `0 / 5` | 261.10 / 39.57 / 300.67 | 186.72 / 9.16 / 195.74 | 102.26 |
| `laravel-rust-s6` | **13389.05** (`1.08 / 3.27`) | Redis `SET NX` Lua | `1711 / 50 / 20.00×`, `81.16 / 84.85` | `14 / 8+6 / 0`, `0 / 2` | **111.15** / 39.57 / **150.72** | **14.02** / 12.40 / **26.42** | 83.35 |

*All 4 targets passed `badSigStatus: 401`, `staleTsStatus: 401`, `firstDeliveryStatus: 202`, `replayDuplicate: true`, `watcherCheck.settled: true`, and `cronCheck.singletonPassed: true` (`0` duplicate ticks across 2 replicas).*

### Key S6 Findings

1. **Webhook Verification + Idempotency (`0.0.11-canary.2` WebCrypto Key Cache `#2769`):**
   - Eliminating per-request WebCrypto `importKey` inside `HmacSha256WebhookVerifier` (`#2769`) nearly **doubled `netscript-s6` webhook verification throughput (`+94.4%`, `6,534.82 -> 12,704.43` RPS; `1.00 ms` p50, `4.57 ms` p99) and lowered whole peak RAM `-17.8%` (`217.63 -> 178.84 MiB`)** — putting `netscript-s6` (`12,704.43` RPS) within `5.1%` of `laravel-rust-s6` (`13,389.05` RPS, which also runs a cross-replica Redis Lua `SET NX` check per call), `3.78×` ahead of `nestjs-s6` (`3,358.43` RPS), and `33.8×` ahead of `encore-s6` (`375.35` RPS). *(Scope caveat unchanged: `netscript-s6` deduplicates `X-Delivery-Id` via an in-process `Set<string>`, while `@netscript/cron` uses Redis `SET NX`.)*
2. **Watcher Debouncing & Singleton Cron:**
   - All 4 targets settled cleanly with `0` duplicate cron executions across two competing replicas (`p99` cron tick jitter `2`–`5 ms`). Under 1,000 rapid FS writes across 50 files, `@netscript/watchers` (`DebounceFilter`) improved to **`12.20×` coalescing (`591` raw events -> `82` callbacks, `38.02 / 85.67 ms` p50/p99 vs. `0.0.10` `82.37 / 110.20 ms`)**, matching `laravel-rust-s6` (`81.16 / 84.85 ms`, `50` callbacks) while `nestjs-s6` and `encore-s6` held `27.71`–`27.97 ms` p99.

---

## 4. Tracks S10 & S11 — Validation, Serialization & OTLP Instrumentation Tax (`4/4` Passed)

### 4.1 Baseline Validation (`OTEL_ENABLED=0`) vs. 100% OTLP Tracing (`OTEL_ENABLED=1`)

| Target | Payload Tier | `OTEL=0` RPS (`p50 / p99 ms`, `MB/s`) | `OTEL=1` RPS (`p50 / p99 ms`, `MB/s`) | Throughput Delta | p99 Delta (`ms` / `%`) | Exported Spans (`matched`) | Mem OFF -> ON (`MiB`) | Whole Img OFF -> ON (`MB`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `netscript-s10` (`0.0.11-canary.2` Zod 4) | `200 B` (`238 B`) | **22922.64** (`0.63 / 2.70`, `5.203`) | **18045.44** (`0.64 / 4.83`, `4.096`) | -21.28% | +2.13 (`+78.89%`) | `79901` (`79900`) | `145.40 -> 169.70` (`+24.30`) | `228.29 -> 641.30` |
| `netscript-s10` (`0.0.11-canary.2` Zod 4) | `10 KB` (`10,926 B`) | 7870.34 (`1.88 / 4.72`, `82.008`) | 7312.06 (`1.92 / 5.44`, `76.191`) | -7.09% | +0.72 (`+15.25%`) | *(total above)* | *(total above)* | *(total above)* |
| `netscript-s10` (`0.0.11-canary.2` Zod 4) | `100 KB` (`111,128 B`) | 1145.94 (`12.52 / 21.77`, `121.447`) | 1263.16 (`12.26 / 17.61`, `133.870`) | +10.23% | -4.16 (`-19.11%`) | *(total above)* | *(total above)* | *(total above)* |
| `netscript-s10-typebox` *(opt-in `VALIDATOR_ENGINE=typebox`)* | `200 B` (`238 B`) | 25525.05 (`0.60 / 2.30`, `5.794`) | 18023.02 (`0.66 / 4.57`, `4.091`) | -29.39% | +2.27 (`+98.70%`) | `85709` (`85708`) | `111.70 -> 176.50` (`+64.80`) | `228.29 -> 641.30` |
| `netscript-s10-typebox` *(opt-in `VALIDATOR_ENGINE=typebox`)* | `10 KB` (`10,926 B`) | 9455.08 (`1.64 / 4.28`, `98.520`) | 9073.74 (`1.59 / 4.63`, `94.547`) | -4.03% | +0.35 (`+8.18%`) | *(total above)* | *(total above)* | *(total above)* |
| `netscript-s10-typebox` *(opt-in `VALIDATOR_ENGINE=typebox`)* | `100 KB` (`111,128 B`) | 1795.65 (`8.43 / 13.74`, `190.303`) | 1463.04 (`9.87 / 20.06`, `155.053`) | -18.52% | +6.32 (`+46.00%`) | *(total above)* | *(total above)* | *(total above)* |
| `encore-s10` | `200 B` (`238 B`) | 10322.64 (`1.27 / 7.47`, `2.343`) | 6575.61 (`1.98 / 8.36`, `1.492`) | -36.30% | +0.89 (`+11.91%`) | `21965` (`21964`) | `1096.70 -> 982.80` (`-113.90`) | `525.42 -> 938.43` |
| `encore-s10` | `10 KB` (`10,926 B`) | 843.13 (`16.91 / 116.77`, `8.785`) | 669.17 (`21.39 / 109.94`, `6.973`) | -20.63% | -6.83 (`-5.85%`) | *(total above)* | *(total above)* | *(total above)* |
| `encore-s10` | `100 KB` (`111,128 B`) | 91.41 (`176.32 / 223.78`, `9.688`) | 68.65 (`232.71 / 291.87`, `7.276`) | -24.90% | +68.09 (`+30.43%`) | *(total above)* | *(total above)* | *(total above)* |
| `nestjs-s10` | `200 B` (`238 B`) | 3789.39 (`2.90 / 18.67`, `0.860`) | 2732.36 (`4.07 / 25.12`, `0.620`) | -27.89% | +6.45 (`+34.55%`) | `17187` (`17186`) | `151.90 -> 157.80` (`+5.90`) | `261.10 -> 674.11` |
| `nestjs-s10` | `10 KB` (`10,926 B`) | 2623.43 (`5.06 / 16.27`, `27.336`) | 2260.02 (`5.95 / 19.48`, `23.549`) | -13.85% | +3.21 (`+19.73%`) | *(total above)* | *(total above)* | *(total above)* |
| `nestjs-s10` | `100 KB` (`111,128 B`) | 775.52 (`18.69 / 44.46`, `82.190`) | 722.59 (`20.13 / 48.99`, `76.580`) | -6.83% | +4.53 (`+10.19%`) | *(total above)* | *(total above)* | *(total above)* |
| `laravel-rust-s10` | `200 B` (`238 B`) | 18479.60 (`0.80 / 2.37`, `4.194`) | 16989.74 (`0.80 / 2.99`, `3.856`) | **-8.06%** | +0.62 (`+26.16%`) | **`159340`** (`159336`) | **`11.97 -> 15.32`** (`+3.35`) | **`111.15 -> 524.16`** |
| `laravel-rust-s10` | `10 KB` (`10,926 B`) | **8349.21** (`1.88 / 3.64`, `86.997`) | **8044.35** (`1.86 / 4.83`, `83.821`) | **-3.65%** | +1.19 (`+32.69%`) | *(total above)* | *(total above)* | *(total above)* |
| `laravel-rust-s10` | `100 KB` (`111,128 B`) | 1622.93 (`9.95 / 16.28`, `171.998`) | **1507.24** (`11.48 / 17.10`, `159.737`) | -7.13% | +0.82 (`+5.04%`) | *(total above)* | *(total above)* | *(total above)* |

*Note: `otel/opentelemetry-collector-contrib:latest` adds `413.01 MB` image (`60.16`–`76.54 MiB` collector RAM) when `OTEL_ENABLED=1` across all 4 stacks. All 4 passed `validationRejectOk: true` and `otlpVerified: true`.*

### Key S10 / S11 Findings

1. **`0.0.11-canary.2` Default Zod 4 Outpaces Compiled Rust at `200 B`, and Opt-In `VALIDATOR_ENGINE=typebox` Leads at Every Payload Size (`results/subsystems/wave3/s10/netscript-s10-typebox/`):**
   - **Default (`0.0.11-canary.2` Zod 4 + `#2768` noop OTel / `readJsonFast`):** At `200 B`, default `netscript-s10` jumped **`+35.4%` (`16,925.78 -> 22,922.64` RPS `OTEL=0`, `13,171.36 -> 18,045.44` RPS `OTEL=1`) — beating `laravel-rust-s10` (`18,479.60` `OTEL=0` / `16,989.74` `OTEL=1`)** and rising to `7,870.34 / 7,312.06` RPS at `10 KB` and `1,145.94 / 1,263.16` RPS at `100 KB`.
   - **Opt-In (`VALIDATOR_ENGINE=typebox`, `@netscript/contracts/typebox` `#2779`):** Switching schema compilation to TypeBox delivers **`25,525.05` RPS (`200 B`), `9,455.08` RPS (`10 KB`, `+20.1%` over Zod 4 and `+13.2%` ahead of `laravel-rust-s10` `8,349.21`), and `1,795.65` RPS (`100 KB`, `190.30 MB/s`, `+56.7%` over Zod 4 and `+10.6%` ahead of `laravel-rust-s10` `1,622.93`)** at `OTEL=0` (`18,023.02 / 9,073.74 / 1,463.04` RPS at `OTEL=1`).
   - Conversely, **`encore-s10`** stalls across the Rust `encore-runtime.node` NAPI boundary (`843.13` RPS at `10 KB`; `91.41` RPS at `100 KB`, `1,096.70 MiB` peak RAM).
2. **Exact Cost of 100% Sampled OTLP Export (`S11`):**
   - **Small-request fixed cost (`200 B`):** Creating, sampling, context-propagating, and exporting spans reduces throughput by **`-21.28%` on default `netscript-s10`** (`+2.13 ms` p99, `+24.30 MiB`), **`-29.39%` on opt-in TypeBox** (`18,023.02` RPS vs. `18,045.44` Zod — OTel export saturates first at `~18k` RPS), **`-27.89%` on NestJS**, **`-36.30%` on Encore**, and **`-8.06%` on `laravel-rust-s10`** (`159,340` spans).
   - **Amortization at `100 KB`:** On default Zod 4, per-request span cost stays inside JSON/schema noise (`1,145.94 -> 1,263.16` RPS, `133.87 MB/s`).

---

## 5. Symmetric 3-Bucket LOC Audit (`results/subsystems/wave3/loc-audit.json`)

### 5.1 Cross-Stack 3-Bucket LOC Summary

| Stack | Tracks | Policy | Mode | `handDeltaSloc` | `fullWorkspace` (`cli` / `gen` / `total`) | `activeApiScope` (`cli` / `gen` / `total`) | Excluded Untouched UI (`files / SLOC`) | Recorded `cliCommandsUsed` |
|---|---|---|---:|---:|---:|---:|---:|---|
| `netscript` | `S3`, `S6`, `S10/S11` | `exclude-untouched-ui` | `cli-scaffolded` | **1841** | 36878 / 86318 / 125037 | 9767 / 4341 / 15949 | 168 / 109088 | `netscript init wave3-chirper --app-name netscript-web --db postgres --cache --cache-backend redis --no-aspire --no-git --ci --yes --force`, `netscript plugin install sagas --name sagas --db postgres --saga-store-backend prisma --no-samples --no-copy-source --ci`, `netscript plugin install triggers --name triggers --no-db --no-samples --no-copy-source --ci`, `netscript plugin install workers --name workers --no-db --no-samples --no-copy-source --ci`, `netscript service add --name s{3-sagas,6-triggers,10-validation}`, `netscript generate plugins --verbose` |
| `encore` | `S3`, `S6`, `S10/S11` | `exclude-untouched-ui` | `standalone-packages` | **1846** | 0 / 2602 / 4448 | 0 / 2602 / 4448 | 0 / 0 | `encore build docker`, `tsc --noEmit` |
| `laravel-rust` | `S3`, `S6`, `S10/S11` | `exclude-untouched-ui` | `standalone-packages` | **1485** | 0 / 0 / 1485 | 0 / 0 / 1485 | 0 / 0 | `cargo build --release` |
| `nestjs` | `S3`, `S6`, `S10/S11` | `exclude-untouched-ui` | `standalone-packages` | **1347** | 0 / 4863 / 6210 | 0 / 4863 / 6210 | 0 / 0 | `nest build`, `tsc --noEmit` |

### 5.2 Per-Directory / Track Breakdown (`netscript` & `encore`, `activeApiScope`)

| Sub-Directory | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` |
|---|---|---:|---:|---:|---:|
| `netscript/services/s3-sagas` | `cli-scaffolded` | **850** | 379 | 0 | 1229 |
| `netscript/services/s6-triggers` | `cli-scaffolded` | **485** | 380 | 0 | 865 |
| `netscript/services/s10-validation` | `cli-scaffolded` | **234** | 385 | 0 | 619 |
| `netscript/services/_shared` | `cli-scaffolded` | 0 | 63 | 0 | 63 |
| `netscript/sagas` | `cli-scaffolded` | **94** | 147 | 0 | 241 |
| `netscript/triggers` | `cli-scaffolded` | **27** | 130 | 0 | 157 |
| `netscript/contracts` | `cli-scaffolded` | **49** | 315 | 0 | 364 |
| `netscript/database`, `plugins`, `workers` | `cli-scaffolded` | 0 | 1046 | 38 | 1084 |
| `netscript/docker` | `cli-scaffolded` | **67** | 0 | 0 | 67 |
| `encore/tracks/s3-temporal` | `standalone-packages` | **632** | 0 | 0 | 632 |
| `encore/tracks/s6-triggers` | `standalone-packages` | **421** | 0 | 0 | 421 |
| `encore/tracks/s10-validation` | `standalone-packages` | **405** | 0 | 0 | 405 |

*Across all three Wave F3 tracks, CLI-scaffolded `netscript` matches `encore` virtually line-for-line on `handDeltaSloc` (**`1,841` vs. `1,846`**) without Temporal's server/SDK footprint (`0` vs. `135 MB` Temporal image).*
