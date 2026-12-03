# Part 2 Spike Report (`sagas-core-native`): Single-CTE PostgreSQL Store, Zero `@saga-bus/*`, and Native Transport Bake-Off

**Date:** 2026-12-03  
**Track:** S3 Chirp Publish Durable Saga (`reserve_quota` -> `persist_chirp` -> `notify_audit`, reverse compensation on `failStep3`, `0` leaked quota invariant)  
**Environment:** Remote DinD (`framework-bench-dind`), `1` App vCPU per replica (`cpuset=2`, `worker-2 cpuset=3`, `--memory=2g`), `2` Infra vCPU (`cpuset=4,5`), `concurrency=16`, `4.0s` timed window after `64`-req warmup + `25x failStep3` + delayed `kill -9` + 2-replica unacked `worker-2` `kill -9` failover  
**Raw Summary JSON:** [`results/spikes/rabbitmq-sagas/part2-summary.json`](../../../results/spikes/rabbitmq-sagas/part2-summary.json)

---

## 1. Executive Summary

Part 1 isolated `PrismaSagaStore`'s multi-query `$transaction` (`~45` SQL roundtrips per 3-step workflow in Wave F3 `netscript-s3-postgres`) as the primary bottleneck holding NetScript Sagas to **`215.66 wf/s`**. Part 2 (`part2-core-native/`) validates removing `@saga-bus/*` completely and replacing Prisma's sequential queries with an atomic **Single-CTE PostgreSQL Store (+ `#2543` transactional outbox)** paired with four hardened in-house transports:

1. **Single-CTE PG Store alone (`pg-cte-inproc`):** Hit **`624.72 wf/s` (`1,874.16 tr/s`)**, **2.90x** (`+189.7%`) faster than `netscript-s3-postgres` (`215.66 wf/s`), cutting p50 latency **`65%` (`70.07 -> 24.60 ms`)**, p99 latency **`72%` (`169.41 -> 48.14 ms`)**, compensation p99 **`63%` (`29.37 -> 10.84 ms`)**, and whole-deployment RAM **`-19.38 MiB` (`200.84 -> 181.46 MiB`)** with **zero sidecars** and **zero leaked quota** (`7,806/7,806` `#2543` outbox rows committed & settled inside the same CTEs).
2. **PostgreSQL `FOR UPDATE SKIP LOCKED` + `LISTEN/NOTIFY` (`pg-cte-listen-notify`):** Reached **`240.80 wf/s` (`175.80 MiB` RAM, zero extra sidecars)** at `1` replica — beating both `netscript-s3-postgres` (`215.66 wf/s`) and Part 1 `r-a-classic-pg` (`173.05 wf/s`) despite full distributed queueing — and achieved `679.84 ms` unacked failover (`51.02%` split) at `2` replicas (`184.72 wf/s` due to PG 2-vCPU lock/tuple contention on shared queue + domain CTEs).
3. **Hardened Redis Streams (`pg-cte-redis-streams`):** Fastest `1`-replica distributed broker at **`382.05 wf/s`** (`235.64 MiB` RAM, `3.54 MiB` Redis sidecar), with fast `XAUTOCLAIM` (`minIdleTimeMs=500`) recovering unacked `worker-2` `kill -9` in **`552.63 ms`** (`54.10%` split, `336.88 wf/s` at `2r`) instead of NetScript's `60,000 ms` default stall.
4. **Fixed Garnet 2.2.14 Lua (`pg-cte-garnet-lua`):** Passed all Lua `EVALSHA` scripts (`garnetFallbackUsed: false`, `0` fallbacks), eliminated `GarnetListTransport`'s `N9` orphaned per-UUID processing list bug via shared topic keys + attempt-fenced Lua `ACK`/`RECLAIM`, and **scaled positively at `2` replicas (`334.82 -> 354.17 wf/s`, `+5.8%`)** with `84.14 ms` p99 and `554.34 ms` unacked failover.
5. **RabbitMQ Classic Apples-to-Apples (`pg-cte-rmq-classic`):** Replacing Prisma with Single-CTE PG lifted RabbitMQ Classic (`1r`) **`+75.8%` (`173.05 -> 304.16 wf/s`)** and made `2`-replica RabbitMQ Classic the **fastest 2-replica distributed configuration (`369.45 wf/s`, `+21.5%` scaling, `63.60 ms` p99, `50.11%` split)** with **`132.63 ms` instant unacked failover** (AMQP TCP-drop requeue), at **`+106.6 MiB`** Erlang broker RAM and **`+175 MB`** broker image over PG-only.

---

## 2. Full Before/After Benchmark Matrix (`part2-summary.json` + Wave F3 + Part 1 Baselines)

All Part 2 runs (`9/9 passed`) verified `errors = 0`, `leakedQuota = 0`, `reservedQuota = 0`, `pendingCount = 0`, `deadLetteredCount = 0`, `activeChirps === completedSagas`, `auditRecords === completedSagas`, and `25/25` `failStep3` rollbacks.

| Configuration | Replicas | Sidecar | Happy `wf/s` | `tr/s` (`3x`) | p50 (ms) | p95 (ms) | p99 (ms) | Comp p99 (ms) | Delayed `kill -9` (ms) | Unacked Failover (ms) | `worker-2` Split % | Whole RAM (MiB) | App / PG / Sidecar (MiB) | Whole Image (MB) | Leaked Quota |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| **Baselines (Wave F3 & Part 1)** | | | | | | | | | | | | | | | |
| `laravel-rust-s3` (Wave F3) | 1 | None | 2,680.51 | 8,041.53 | 4.89 | — | 13.95 | — | 131.48 | — | — | 85.44 | — | — | 0 |
| `nestjs-s3` BullMQ (Wave F3) | 1 | Redis | 725.95 | 2,177.85 | 19.12 | — | 58.30 | — | 2,118.32 | — | — | 152.98 | — | — | 0 |
| `r-c-classic-redis` (Part 1, Redis store) | 1 | Redis + RMQ | 551.46 | 1,654.37 | 27.03 | — | 74.66 | — | — | — | — | 269.91 | — | — | 0 |
| `netscript-s3-postgres` (Wave F3, Prisma) | 1 | None | 215.66 | 646.98 | 70.07 | — | 169.41 | 29.37 | 552.92 | — | — | 200.84 | — | 739.83 | 0 |
| `r-a-classic-pg` (Part 1, Prisma + RMQ) | 1 | RMQ | 173.05 | 519.15 | 85.65 | — | 157.13 | 21.82 | — | 589.42 | — | 329.21 | — | 899.57 | 0 |
| **Part 2 (`sagas-core-native`, Single-CTE PG)** | | | | | | | | | | | | | | | |
| **`pg-cte-inproc`** | 1 | None | **624.72** | **1,874.16** | **24.60** | 36.94 | **48.14** | 10.84 | **438.67** | — | — | 181.46 | 89.49 / 91.97 / 0 | **686.44** | **0** |
| **`pg-cte-listen-notify-1r`** | 1 | None | 240.80 | 722.40 | 65.04 | 85.43 | 99.68 | 29.73 | 1,279.71 | — | — | **175.80** | 83.30 / 92.50 / 0 | **686.44** | **0** |
| **`pg-cte-listen-notify-2r`** | 2 | None | 184.72 | 554.16 | 81.28 | 113.74 | 126.25 | 25.77 | 1,304.19 | 679.84 | 51.02% | 311.68 | (81.96+80.72) / 149.00 / 0 | **686.44** | **0** |
| **`pg-cte-redis-streams-1r`** | 1 | Redis 7 | **382.05** | **1,146.15** | **37.81** | 60.77 | 181.78 | 14.09 | 1,221.12 | — | — | 235.64 | 126.40 / 105.70 / 3.54 | 726.01 | **0** |
| **`pg-cte-redis-streams-2r`** | 2 | Redis 7 | 336.88 | 1,010.64 | 40.39 | 84.32 | 280.36 | 11.94 | 1,199.43 | 552.63 | 54.10% | 338.52 | (110.10+88.89) / 135.70 / 3.83 | 726.01 | **0** |
| **`pg-cte-garnet-lua-1r`** | 1 | Garnet 2.2 | 334.82 | 1,004.46 | 44.03 | 79.16 | 103.29 | 15.01 | 1,232.18 | — | — | 295.84 | 127.60 / 103.10 / 65.14 | 942.21 | **0** |
| **`pg-cte-garnet-lua-2r`** | 2 | Garnet 2.2 | 354.17 | 1,062.51 | 43.11 | 67.50 | 84.14 | 15.01 | 1,227.04 | 554.34 | 48.01% | 415.98 | (116.30+91.22) / 141.30 / 67.16 | 942.21 | **0** |
| **`pg-cte-rmq-classic-1r`** | 1 | RMQ 4.x | 304.16 | 912.48 | 51.63 | 67.30 | 74.51 | **8.85** | 1,227.93 | — | — | 285.85 | 84.87 / 92.38 / 108.60 | 861.66 | **0** |
| **`pg-cte-rmq-classic-2r`** | 2 | RMQ 4.x | **369.45** | **1,108.35** | 42.47 | 56.55 | **63.60** | 15.65 | 1,185.92 | **132.63** | **50.11%** | 382.85 | (84.38+84.47) / 107.40 / 106.60 | 861.66 | **0** |

*Note on `delayedCrashRecovery` timing:* For `pg-cte-inproc` (`438.67 ms`), restarting `app-1` executes `resumeIncompleteAndOutbox()` immediately on startup (faster than the remaining `1,200 ms` delay). For all 4 transport modes (`1,185–1,304 ms`), `step3_notify_audit` legitimately waits out the `1,200 ms` scheduled delay in the external/durable queue while `app-1` crashes & restarts, proving broker/queue delayed-message survival across `kill -9`.

---

## 3. Single-CTE PG Store & `#2543` Outbox Architecture (`single-cte-pg-store.ts`)

Wave F3 (`netscript-s3-postgres`) executed `~45–48` SQL roundtrips per 3-step workflow (`hasAppliedTransition` + `findByCorrelation` + `load` + `BEGIN` + 5 Prisma queries + `COMMIT` + separate domain `BEGIN/SELECT/UPDATE/INSERT/COMMIT` per step).

`SingleCtePgSagaStore` (`part2-core-native/src/single-cte-pg-store.ts`) implements **both**:
1. The standard `@netscript/plugin-sagas-core/ports` `SagaTransitionStore` (`commitTransition` committing `saga_runtime_command_applied_key`, optimistic-CAS `saga_runtime_state`, `saga_runtime_correlation`, `saga_runtime_transition`, and `#2543` `saga_effect_outbox` in **1 SQL query**), verified by `tests/cte_and_transports_test.ts`.
2. Unified S3 Single-CTE step commits (`initChirpSagaCte`, `step1ReserveQuotaCte`, `step2PersistChirpCte`, `step3CompleteOrCompensateCte`) fusing all 5 runtime/outbox tables + domain tables (`s3_sagas`, `s3_quota_reservations`, `s3_chirps`, `s3_audits`) into **1 PostgreSQL query per step (`4` PG roundtrips total per workflow)**:
   - **`applied_key` deduplication first:** `key_ins AS (INSERT INTO saga_runtime_command_applied_key ... ON CONFLICT DO NOTHING RETURNING 1)` gates every subsequent CTE (`WHERE EXISTS (SELECT 1 FROM key_ins)`), preventing duplicate quota/chirp/audit side effects on crash replay.
   - **Zero-extra-RTT `#2543` outbox settlement:** Step `k` inserts Step `k+1`'s `saga_effect_outbox` row with `status = 'pending'` and `next_attempt_at = NOW() + (delayMs + 1500ms)`, and Step `k+1`'s own CTE sets Step `k`'s `outbox_id` to `status = 'dispatched'` in the **same SQL statement**. A `250 ms` sweeper (`claimDueOutboxRows` via `FOR UPDATE SKIP LOCKED`) recovers any row stranded if a worker dies between PG `COMMIT` and `transport.publish()`.
   - **PostgreSQL Planner Gotcha Caught & Fixed:** Initially placing `SELECT pg_notify('s3_done', ...)` in an unreferenced `WITH notify_done AS (...)` CTE allowed PostgreSQL's planner to prune the `SELECT`-only CTE (`2r` `worker-2` completions fell back to `50 ms` polling, raising compensation p99 to `581.97 ms` on `pg-cte-listen-notify-2r` and `220.49 ms` on `redis-streams-2r`). Moving `pg_notify('s3_done', json_build_object(...)::text)` into the **outer `SELECT` projection** guaranteed post-commit transactional delivery without an extra `getSaga` roundtrip: `compP99` dropped to `25.77 ms` (`listen-notify-2r`), `11.94 ms` (`redis-streams-2r`), and `15.65 ms` (`rmq-classic-2r`), while boosting `garnet-lua-2r` (`+83.8 wf/s`) and `rmq-classic-2r` (`+50.25 wf/s`).

---

## 4. Transport Comparison, 2-Replica Scaling, & Garnet `2.2.14` Lua Findings

### 4.1 Garnet `2.2.14` (`--lua --lua-transaction-mode`) Verification & `N9` Fix
Probed and verified live against `ghcr.io/microsoft/garnet:latest` (`garnet_version: 2.2.14`, `redis_version: 7.4.3`) in `tests/cte_and_transports_test.ts` and both benchmark runs (`garnetFallbackUsed: false` across all runs):
- **Supported commands verified:** `SCRIPT LOAD` + `EVALSHA`, `HSET`, `HGET`, `HDEL`, `HINCRBY`, `LPUSH`, `RPOP`, `ZADD`, `ZREM`, `ZRANGEBYSCORE ... LIMIT`, `cjson`, `SUBSCRIBE`/`PUBLISH`, and `BLMOVE`.
- **Key-locking constraint:** Under Garnet `--lua-transaction-mode`, every touched key must be declared statically in `KEYS[]` (dynamic key string concatenation inside Lua fails Garnet's lock planner).
- **How `GarnetLuaTransport` fixes NetScript bug `N9`:** NetScript's `GarnetListTransport` isolates inflight work under `processing:${randomUuid}`, permanently stranding unacked messages when a consumer receives `kill -9`. `GarnetLuaTransport` uses **6 static topic-scoped keys** (`ready`, `inflight` ZSET scored by `expireAtMs`, `payloads` HASH, `attempts` HASH, `dlq` LIST, `delayed` ZSET), claims atomically in `CLAIM_BATCH_SCRIPT` (`RPOP` + `ZADD inflight`), wakes idle workers via `PUBLISH`/`SUBSCRIBE` (with `150 ms` safety wake), **fences `ACK_SCRIPT` and `NACK_SCRIPT` by `HGET attempts == deliveryAttempt`** (preventing slow zombie workers from deleting a reclaimed lease), and reclaims dead workers via `RECLAIM_SCRIPT` (`ZRANGEBYSCORE -inf nowMs LIMIT 0 32` + atomic `ZREM` winner check). Non-Lua `BLMOVE` + direct ZSET fallback remains built in if scripting is unavailable.

### 4.2 Scaling & Failover Behavior (`1r` vs `2r`)
| Transport | `1r -> 2r` Delta | Failover Mechanism & Speed | Bottleneck & Operational Profile |
| --- | --- | --- | --- |
| **`pg-listen-notify`** | `240.80 -> 184.72` (**-23.3%**) | `600 ms` SQL lease -> **`679.84 ms`** | Zero sidecars (`175.8 MiB` `1r`), `0` ops overhead; `2r` saturates `2-vCPU` PG via queue tuple churn (`INSERT`+`UPDATE SKIP LOCKED`+`DELETE`) + domain CTEs |
| **`redis-streams`** | `382.05 -> 336.88` (**-11.8%**) | `500 ms` `XAUTOCLAIM` -> **`552.63 ms`** | Fastest `1r` broker (`382.05 wf/s`), tiny `3.5–3.8 MiB` Redis RAM; pipelined `XACK+XDEL` prevents stream bloat; `2r` p99 tail (`280.36 ms`) reflects 2-replica PG + single-threaded Redis coordination |
| **`garnet-lua`** | `334.82 -> 354.17` (**+5.8%**) | `500 ms` ZSET Lua reclaim -> **`554.34 ms`** | Positive `2r` scaling & tight `84.14 ms` p99; multithreaded Garnet server (`~65 MiB` RAM, `+256 MB` container image); fixes `N9` cleanly |
| **`rabbitmq-classic`** | `304.16 -> 369.45` (**+21.5%**) | AMQP TCP-drop immediate requeue -> **`132.63 ms`** | Fastest `2r` distributed throughput (`369.45 wf/s`), tightest `2r` p99 (`63.60 ms`), `4.2x` faster unacked `kill -9` failover (`132.63 ms`), exact `50.11%` split; costs `+106.6 MiB` Erlang RAM & `+175 MB` image |

*(Note: `pg-cte-listen-notify` could optionally fuse `enqueue(step k+1)` directly into step `k`'s `SingleCtePgSagaStore` statement, saving 3 more PG roundtrips/workflow when PG acts as both store and transport.)*

---

## 5. Static Code Audit: Deleting `@saga-bus/core` & Transport / Aspire Unification

### 5.1 Exact Cleanup Required to Delete `@saga-bus/core` from `/home/agent/projects/netscript/repo/`
Static inspection shows **zero `.ts` source files** import `'@saga-bus/core'` anymore; runtime orchestration already runs natively on `SagaEngine` + `SagaBusPort`! Remaining references fall into **3 tiny buckets**:

1. **Manifest & catalog declarations (root cause keeping `deno.lock` polluted):**
   - `packages/plugin-sagas-core/package.json:5`: remove `"@saga-bus/core": "catalog:"`.
   - `deno.json:282`: remove `"@saga-bus/core": "^0.2.2"`.
   - Regenerate lockfiles (`deno.lock:191,2760`, `packages/fresh-ui/deno.lock:117`, `packages/cli/tests/fixtures/postgres-normalizer/deno.lock:175`) — also drops stale unreferenced `deno.lock:192,2766` `@saga-bus/transport-rabbitmq@0.2.2`.
   - **Resolved graph proof (`deno info` on `part2-core-native/src/s3-app.ts`):** `@netscript/plugin-sagas-core@0.0.10` from JSR resolved cleanly with **0 `@saga-bus/*` packages** and **0 `typescript@7.0.2` packages**. *(Caveat for monorepo root lockfile: `prisma@7.10.1`, `@tanstack/db@0.15.2`, and `@durable-streams/server@0.3.9` independently declare `typescript@7.0.2` peer dependencies in root `deno.lock`; deleting `@saga-bus/core` eliminates `plugin-sagas-core`'s own `typescript@7.0.2` pull across downstream saga-only apps & fixtures.)*
2. **Legacy `SagaBus`-named internal abstractions (optional rename/cleanup, zero `@saga-bus/core` imports):**
   - `packages/plugin-sagas-core/src/abstracts/abstract-saga-bus.ts` (44 lines; unused outside barrel `src/abstracts/mod.ts:70`).
   - `packages/plugin-sagas-core/src/adapters/saga-bus-bridge.ts` (508 lines; only instantiated by `createNativeBus()` in `src/runtime/create-saga-runtime.ts:100` and template `tests/fixtures/transition-store/saga-relay-cohort.ts.template:142,155`).
   - `packages/plugin-sagas-core/src/ports/saga-bus-port.ts` (57 lines), `src/testing/memory-saga-bus.ts` (100 lines), and default Redis/Garnet key prefixes `'saga-bus:'` in `list-transport-commands.ts:89` and `redis-transport-commands.ts:134,143`. Keep `SagaBusPort` / rename only in a breaking major if desired; deleting `AbstractSagaBus` and simplifying `createSagaRuntime` to return `SagaEngine` directly saves ~550 LOC of adapter boilerplate.
3. **Store replacement (`PrismaSagaTransitionStore`):**
   - `packages/plugin-sagas-core/src/stores/prisma-saga-transition-store.ts` (327 lines) causes the multi-query `$transaction` latency. Replacing its `commitTransition` body with our Single-CTE SQL (`pg` / `$queryRaw` CTE) yields the **`2.90x`** speedup immediately without changing `SagaTransitionStore`.

### 5.2 `@netscript/queue` + `packages/aspire` Unification vs Adding RabbitMQ to `packages/aspire`
- **Current duplication & gap:**
  - `packages/queue/` (`@netscript/queue`) **already implements** `AmqpAdapter` (`@fedify/amqp` + `amqplib`), `PostgresAdapter` (`npm:pg`), `RedisAdapter` (with Garnet `--lua --lua-transaction-mode`-compatible `_redis-lease-script.ts` + `_redis-delayed-script.ts`), and `DenoKvAdapter` — and `packages/queue/factory/create-queue.ts:148,315-334` already looks for Aspire env var `services__rabbitmq__amqp__0`!
  - Meanwhile, `packages/plugin-sagas-core/src/transports/` re-built two separate custom transports (`GarnetListTransport` with `N9` and `NetScriptRedisTransport` with 60s PEL timeout) instead of wrapping `@netscript/queue`.
  - Meanwhile, `packages/aspire/` (`src/ports/aspire-builder-port.ts`, `config.ts`) only provisions Postgres/MySQL/MSSQL, Redis, Garnet, and Deno KV — **`0` RabbitMQ/AMQP matches exist in `packages/aspire/`**.
- **Engineering effort comparison:**
  - **Path A — Unify `plugin-sagas-core` over Single-CTE PG Store + `@netscript/queue` (upgrade `PostgresAdapter` to `SKIP LOCKED` + `LISTEN/NOTIFY`):** ~**3–5 days**, pure TypeScript inside `plugin-sagas-core` + `queue`, zero new containers or Aspire `.NET` integration needed, delivers **`624.72 wf/s`** inproc (`2.9x`), **`382 wf/s`** Redis / **`354 wf/s`** Garnet-Lua (`N9`-free!), and **`241 wf/s`** zero-sidecar PG transport.
  - **Path B — Add RabbitMQ (`addRabbitMq`) to `packages/aspire` + `packages/cli` + `sagas-contribution.ts`:** ~**1–2 weeks**, cross-cutting across Aspire C#/TypeScript builder generation (`AppHost.ts`/manifest/healthchecks/secrets), CLI config schemas, `compose-apphost`, and E2E runtime readiness gates, while imposing **`+107 MiB`** Erlang broker RAM & **`+175 MB`** image per deployment.

---

## 6. Recommendation: **Go on Single-CTE PG + `@saga-bus/core` Deletion + Queue Transport Unification; Defer (`Wait`) Aspire RabbitMQ to Enterprise HA Opt-In**

1. **Immediate Go (`0.0.10` / next patch):**
   - Delete `"@saga-bus/core"` from `packages/plugin-sagas-core/package.json:5` and `deno.json:282` and refresh downstream lockfiles.
   - Replace `PrismaSagaTransitionStore`'s sequential queries with the **Single-CTE PG Store (+ `#2543` outbox)** (`215.66 -> 624.72 wf/s` verified!).
   - Fix `GarnetListTransport` (`N9` bug) and `NetScriptRedisTransport` (`60,000 ms` `XAUTOCLAIM`) by unifying `SagaTransportPort` over `@netscript/queue`'s Garnet Lua lease (`_redis-lease-script.ts`) or adopting `GarnetLuaTransport` + `RedisStreamsTransport` (`minIdleTimeMs=500`) + `PgListenNotifyTransport` (`SKIP LOCKED` + `LISTEN/NOTIFY`, zero sidecars).
2. **Wait / Opt-in (`External` first, `Aspire` later only if demanded):**
   - Expose `RabbitMqSagaTransport` (or `AmqpAdapter` bridge) behind an external `AMQP_URL` transport option for enterprise users who bring RabbitMQ and need **`> 350 wf/s` multi-replica fan-out + `133 ms` instant TCP-drop failover**, WITHOUT bloating NetScript's default Aspire scaffold with `+107 MiB` Erlang RAM until multi-node queue HA is prioritized.
