# Spike Lane 4 Report: RabbitMQ Saga Transport (`rabbitmq-sagas`)

> **Artifacts:**  
> - Spike source & harness: `extended/spikes/rabbitmq-sagas/`  
> - Machine-readable benchmark output: `results/spikes/rabbitmq-sagas/summary.json` (`mode: full`, `7/7` configurations passed, `0` failed)  
> - Reference Wave F3 baselines: `results/subsystems/wave3/summary.json` (`wave3/REPORT.md`)  
> - Target runtime: Deno `2.9.8` (`v8 15.0.245.2-rusty`, `typescript 6.0.3`), `rabbitmq:4-alpine` (`4.4.1`), `postgres:18`, `redis:7-alpine` in remote DinD (`framework-bench-dind:2375`)

---

## 1. Executive Verdict: **WAIT** (Skip `@saga-bus/transport-rabbitmq`; Adopt `amqplib@2.4.3` Opt-In Post-`#2543`)

1. **Skip `@saga-bus/transport-rabbitmq@0.2.2` unconditionally.** On Deno `2.9.8` + RabbitMQ `4.4.1`, `@saga-bus/transport-rabbitmq` uses unconfirmed `createChannel()`, silently drops `delayMs: 300` messages to **`1.89 ms`** (no `rabbitmq_delayed_message_exchange` plugin in stock `rabbitmq:4-alpine`), lacks Quorum/DLX/DLQ wiring and custom TLS `socketOptions`, forces `amqplib@0.10.9` + `@saga-bus/core@0.2.2` + `typescript@7.0.2` (`27` transitive npm deps, `29.88 MB`), and mismatches NetScript's `SagaTransportPort` ack handle.
2. **Do NOT make RabbitMQ the default saga transport or treat AMQP `confirmChannel` as a substitute for `#2543`.**
   - When paired with NetScript's existing `PrismaSagaStore` + PG 18 (`R-A`), adding RabbitMQ Classic (`confirmChannel` + manual `ack` across 3 workflow hops) reduces single-replica throughput by **`-19.8%`** (`215.66` -> `173.05 wf/s`) and adds **`+128.37 MiB` whole-deployment peak RAM** (`200.84` -> `329.21 MiB`, of which Erlang/BEAM RabbitMQ consumes `113`–`166 MiB`) and **`+159.74 MB` image footprint** (`739.83` -> `899.57 MB`).
   - Crucially, AMQP publisher confirms only protect the **Post-Publish -> Broker** boundary; they do **not** close the **`#2543` Store-Commit <-> Broker-Publish split-brain window** if the process dies after PG `COMMIT` and before `basic.publish` (for HTTP-originated transitions or transitions emitting side-effect intents).
3. **Wait and offer `RabbitMqSagaTransport` (`amqplib@2.4.3`) as an opt-in multi-replica/enterprise transport once `#2543` lands:**
   - **Store-vs-Broker isolation (`R-C-classic-redis`)** proves RabbitMQ Classic + `confirmChannel` is *not* the bottleneck: on `1` app vCPU with Redis 7, it drives **`551.46 wf/s` (`1,654.37 tr/s`)** at **`27.03 ms` p50 / `74.66 ms` p99** (`269.91 MiB` whole RAM), **`3.19×` faster** than `R-A` (PG 18) and **`16.52×` faster** than Encore + Temporal (`33.38 wf/s`).
   - **Multi-replica scale-out & instant failover (`R-D-2replica-pg`)** achieves **`49.4% / 50.6%`** (`178 / 182` steps) competing-consumer distribution and **`1.12 ms` unacked failover recovery** when `worker-2` is killed mid-handler (`kill -9`)—`1,891×` faster than NestJS BullMQ stall recovery (`2,118.32 ms`), `1,670×` faster than Temporal (`1,870.82 ms`), and avoiding `NetScriptRedisTransport`'s `60,000 ms` `minIdleTimeMs` and `GarnetListTransport`'s orphaned random-`consumerName` processing list bug (`N9`).

---

## 2. Protocol & Library Fit (`amqplib@2.4.3` vs. `@saga-bus/transport-rabbitmq@0.2.2` on Deno `2.9.8`)

Verified in `probes/fit_test.ts` and `tests/rabbitmq_transport_test.ts` against `rabbitmq:4-alpine` (`4.4.1`) over both `amqp://` (`node:net`) and `amqps://` (`node:tls` with self-signed TLS certs):

| Dimension | `amqplib@2.4.3` (Direct) | `@saga-bus/transport-rabbitmq@0.2.2` |
|---|---|---|
| Dependency footprint (`deno info`) | **`0` transitive npm deps (`374.9 KB`)** | `27` transitive npm deps (`29.88 MB`, pulls `@saga-bus/core`, `amqplib@0.10.9`, `typescript@7.0.2` Linux binary `26.65 MB`) |
| TypeScript types (`deno check`) | **Pass (`0` errors)**, ships first-party `index.d.ts` (`ConfirmChannel`, `RecoveryOptions`, `SocketOptions`) | Pulls `amqplib@0.10.9` peer warning when `amqplib@2.4.3` is in graph; hides `SocketOptions`, `ConfirmChannel`, queue `arguments` |
| Deno `node:net` (`amqp://`) & `node:tls` (`amqps://`) | **Pass** (`282 ms` TCP suite, `199 ms` TLS `TLSSocket` suite, zero sanitizer leaks on `close()`) | TCP works; `ConnectionManager` passes no `socketOptions` to `amqp.connect()`, blocking custom CA / `rejectUnauthorized` TLS config |
| Publisher reliability | Native `createConfirmChannel()` (per-message callback + `waitForConfirms()` batching) | Uses plain `createChannel()` (`channel.publish(...)` fire-and-forget; ignores backpressure return boolean) |
| Delayed step delivery on stock RabbitMQ `4.4.1` | Implemented via **DLX + tiered TTL queues** (`50 ms`..`60 s`); **`260 ms` delay verified `>= 230 ms`** | Sets `headers["x-delay"]` on a `topic` exchange without `rabbitmq_delayed_message_exchange`; **`delayMs: 300` delivered in `1.89 ms` (zero delay!)** |
| DLQ & Poison-Message Routing | Explicit `.dlx` + `.dlq.<topic>` + `x-delivery-count`/`x-acquired-count`/`x-retry-count` bounded retries | `channel.nack(msg, false, false)` with no DLX configured -> **messages silently dropped** |
| NetScript `SagaTransportPort` fit | Cleanly implements `start`, `stop`, `publish`, `publishDelayed`, `subscribe` with `RabbitMqTransportAck` | Implements `@saga-bus/core` `Transport` (`endpoint`/`group`), auto-acks without `SagaTransportAck` handle |

### Critical Deno + RabbitMQ 4.x Compatibility Findings
1. **Nagle + 40 ms Linux TCP Delayed-ACK Trap in `amqplib` (`noDelay`):**
   `amqplib/2.4.3/lib/connect.js` sets `const noDelay = !!sockopts.noDelay;`—defaulting `TCP_NODELAY` to **`false`**! During initial benchmarking (`r-a-classic-pg` without `noDelay: true`), sequential 3-hop `failStep3` compensation latency hit **`91.65 ms` p50 (`97.69 ms` p99)** due to 40 ms TCP delayed ACKs on small AMQP confirm/ack frames. Setting `noDelay: true` in `RabbitMqSagaTransport.start()` dropped sequential compensation p50 **`6.91×`** to **`13.26 ms` (`16.90 ms` full run)**!
2. **RabbitMQ `4.4.1` Disallows `durable: false` Non-Exclusive Queues:**
   Stock RabbitMQ `4.4.1` rejects `assertQueue(q, { durable: false })` with `541 INTERNAL-ERROR: Feature transient_nonexcl_queues is deprecated`. All transport queues and delay buckets must be `durable: true` (or `exclusive: true`).
3. **RabbitMQ `4.4.1` Quorum Queue `x-acquired-count` Header:**
   On local `nack(msg, false, true)` redeliveries, RabbitMQ `4.4.1` Quorum Queues set **`x-acquired-count`** (`1, 2, 3...`) rather than `x-delivery-count`, and `x-delivery-limit: 3` did not auto-dead-letter our `flaky` test (looping `9,642` times in `5s`) until `RabbitMqSagaTransport` checked `headers["x-delivery-count"] ?? headers["x-acquired-count"] ?? headers["x-retry-count"]`. Checking all three bounds retries cleanly to `maxDeliveries` across both Classic and Quorum.
4. **Stock `rabbitmq:4-alpine` Plugins:**
   `rabbitmq-plugins list` confirms `rabbitmq_delayed_message_exchange` is **not** shipped in stock `rabbitmq:4-alpine` (`4.4.1`); stock deployments must use AMQP-native DLX + TTL queues (or Quorum + DB scheduler) rather than third-party Erlang plugins.

---

## 3. Track S3 Benchmark Results (`mode: full`, `concurrency=16`, `duration=4000ms`, `1` app vCPU per replica)

### 3.1 Full Comparison Matrix (Wave F3 Baselines vs. RabbitMQ Spike Targets)

| Target | Broker / Queue / Store | Workflows/s (`transitions/s 3×`) | Happy `p50 / p95 / p99` (`ms`) | Comp `25/25` `p50 / p99` (`ms`, leaked) | Delayed Kill-9 Recovery (`ms`, leaked) | Unacked Kill-9 Recovery (`ms`, `attempts`, leaked) | Whole Img (`MB`) | App / Sidecars / Whole Peak RAM (`MiB`) | App Peak CPU% |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `encore-s3` *(Wave F3)* | Temporal Server + PG 18 | 33.38 (`100.15`) | 428.63 / 929.65 / 958.36 | 250.38 / 299.73 (`0`) | 1,870.82 (`0`) | *n/a* | 1,134.32 | 199.00 / 208.79 / 407.79 | 91.16 |
| `netscript-s3-kv` *(Wave F3)* | None / Deno KV SQLite | 114.30 (`342.89`) | 129.82 / 179.28 / 283.83 | 33.17 / 78.59 (`0`) | 560.04 (`0`) | *n/a* | **265.98** | 136.40 / **0.00** / **136.40** | 76.99 |
| `netscript-s3-postgres` *(Wave F3)* | None / PG 18 (`PrismaSagaStore`) | 215.66 (`646.98`) | 70.07 / 111.76 / 169.41 | 15.25 / 29.37 (`0`) | 552.92 (`0`) | *n/a* | 739.83 | 150.00 / 66.64 / 200.84 | 102.83 |
| `nestjs-s3` *(Wave F3)* | BullMQ (Redis 7) + PG 18 | 725.95 (`2,177.85`) | 19.12 / 41.72 / 58.30 | 5.20 / 7.16 (`0`) | 2,118.32 (`0`) | *n/a* | 774.52 | 81.11 / 71.87 / 152.98 | 101.75 |
| `laravel-rust-s3` *(Wave F3)* | `laravel::workflow` / PG 18 | **2,680.51** (`8,041.53`) | **4.89 / 10.22 / 13.95** | **1.44 / 3.22** (`0`) | **131.48** (`0`) | *n/a* | 585.00 | **9.06** / 76.38 / **85.44** | 69.43 |
| **`r-a-classic-pg`** | RMQ Classic (confirm) + PG 18 | **173.05** (`519.15`) | 85.65 / 134.24 / 157.13 | 16.90 / 21.82 (`0`) | 618.52 (`0`) | 589.42 (`2`, `0`) | 899.57 | 152.20 / 201.79 / 329.21 | 102.63 |
| **`r-b-quorum-pg`** | RMQ Quorum (Raft+confirm) + PG 18 | **175.29** (`525.86`) | 85.75 / 136.23 / 198.16 | 17.72 / 28.64 (`0`) | 559.44 (`0`) | 640.34 (`2`, `0`) | 899.57 | 152.00 / 206.51 / 332.41 | 102.62 |
| **`r-c-classic-redis`** | RMQ Classic (confirm) + **Redis 7** | **551.46** (`1,654.37`) | **27.03 / 40.95 / 74.66** | **6.06 / 15.19** (`0`) | 608.61 (`0`) | 768.50 (`2`, `0`) | **465.29** | 136.80 / 136.50 / **269.91** | 102.78 |
| **`r-c-classic-kv`** | RMQ Classic (confirm) + **Deno KV** | 88.58 (`265.73`) | 176.32 / 214.54 / 229.55 | 30.15 / 41.59 (`0`) | 673.70 (`0`) | 566.72 (`2`, `0`) | 425.72 | 141.10 / 129.80 / 263.20 | 89.64 |
| **`r-d-batched-pg`** | RMQ Classic (`batched` 1ms) + PG 18 | 145.33 (`435.99`) | 96.96 / 189.96 / 248.76 | 29.35 / 40.34 (`0`) | 832.46 (`0`) | 598.34 (`2`, `0`) | 899.57 | 150.90 / 181.23 / 313.73 | 101.11 |
| **`r-d-noack-pg`** | RMQ Classic (`noConfirm+noAck`) + PG 18 | 163.98 (`491.94`) | 90.36 / 152.76 / 247.58 | 32.86 / 49.06 (`0`) | *skipped* | **LOST (`running`, `4371.79` timeout)** | 899.57 | 150.60 / 179.82 / 325.00 | 102.03 |
| **`r-d-2replica-pg`** | RMQ Classic (confirm) + PG 18 (`2` replicas) | **210.72** (`632.15`) | 72.32 / 106.55 / 197.59 | 22.36 / 33.03 (`0`) | 824.81 (`0`) | **1.12** (`2`, `0`) | 899.57 | 266.40 / 218.46 / 484.86 | 186.46 |

*Per-container RAM breakdown (`perContainerPeakMiB`): `r-a-classic-pg` (`rabbitmq: 160.30, postgres: 65.01, app: 152.20`), `r-b-quorum-pg` (`rabbitmq: 166.40, postgres: 66.71, app: 152.00`), `r-c-classic-redis` (`rabbitmq: 121.60, redis: 18.70, app: 136.80`), `r-c-classic-kv` (`rabbitmq: 129.80, app: 141.10`), `r-d-2replica-pg` (`rabbitmq: 119.60, postgres: 102.50, replica-1: 135.40, replica-2: 145.30`).*

---

## 4. Deep-Dive Analysis

### 4.1 Store vs. Broker Cost (`R-A` vs. `R-C-classic-redis` vs. `R-C-classic-kv`)
- **PostgreSQL `PrismaSagaStore` + domain transactions dominate latency:** Under identical RabbitMQ Classic (`per-message` confirm + manual `ack` across all 3 saga steps), switching the saga store from PG 18 (`R-A`: `173.05 wf/s`, `85.65 ms` p50) to Redis 7 (`R-C-classic-redis`: `551.46 wf/s`, `27.03 ms` p50) increases throughput **`3.19×`** (`1,654.37` AMQP transitions/s on `1` vCPU) and cuts happy p50 by **`3.17×`**.
- **Comparing `R-A` (`173.05 wf/s`) vs. `netscript-s3-postgres` (`215.66 wf/s`):** Moving from in-process `SagaBusBridge` to 3-hop AMQP choreography over `RabbitMqSagaTransport` lowers single-replica throughput by **`-19.8%`** (`+15.58 ms` p50, `-12.28 ms` better p99) while adding RabbitMQ's `160.30 MiB` Erlang VM peak RAM and `175.22 MB` image.
- **Why `nestjs-s3` hits `725.95 wf/s` over PG 18 while `R-A` hits `173.05 wf/s`:** Two architectural differences explain the gap: (1) `nestjs-s3` dispatches **1** BullMQ job per workflow (executing the 3 PG steps inside one worker pass rather than 3 separate broker roundtrips), and (2) `nestjs-s3` writes directly to `saga_runs` without `PrismaSagaStore`'s additional `saga_runtime_state` + `saga_runtime_correlation` + `saga_runtime_transition` + `saga_runtime_command_applied_key` audit/replay tables per step.
- **Embedded KV (`R-C-classic-kv`) is counterproductive with an external broker:** Adding RabbitMQ to Deno KV drops throughput from `114.30` to `88.58 wf/s` (`-22.5%`) and nearly doubles whole RAM (`136.40` -> `263.20 MiB`), destroying KV's zero-sidecar footprint advantage.

### 4.2 Classic vs. Quorum vs. Delayed-TTL Recovery (`R-A` vs. `R-B`)
- **Steady-state parity on single-node RabbitMQ (`173.05` vs. `175.29 wf/s`):** Because `1` app vCPU + PG 18 (`~5.7 ms/wf` at `c=16`) bottlenecks before RabbitMQ does, Quorum Queue's single-node Raft WAL fsync is hidden in the mean (`85.65` vs `85.75 ms` p50), though Raft surfaces in tail latency (`157.13` -> `198.16 ms` happy p99; `21.82` -> `28.64 ms` comp p99) and slightly higher Erlang memory (`166.40` vs `160.30 MiB`). In a 3-node replicated cluster, Quorum would additionally pay cross-node Raft consensus RTT on every `confirmChannel` publish.
- **Broker `kill -9` + restart recovery (`brokerRecovery`):** When `rabbitmq` itself was killed (`docker kill -s KILL`) `150 ms` into an `800 ms` delayed saga (`delayMs: 800`, held inside RabbitMQ's TTL delay queue) and restarted:
  - **`r-a-classic-pg`**: RabbitMQ restarted in **`2,975.71 ms`**, `sagaCompleted: true`, `leakedQuota: 0`.
  - **`r-b-quorum-pg`**: RabbitMQ restarted in **`2,932.35 ms`**, `sagaCompleted: true`, `leakedQuota: 0`.
  - *Caveat:* On a single-node Classic queue, `confirmChannel` can confirm once buffered before RabbitMQ's periodic disk flush (`~200 ms`), whereas Quorum queues fsync the `ra` Raft log before confirming and replicate across nodes in multi-broker deployments.
- **Dead-letter + TTL delay queues (`publishDelayed`) vs. `x-delayed-message`:**
  Our tiered power-of-2 TTL delay queues (`50 ms`..`60,000 ms`, `x-deliver-at` header) survive app `kill -9` (`chaosKillRecovery`: `559.44–618.52 ms` including container restart) and broker `kill -9` using **100% standard AMQP 0-9-1**, avoiding the non-bundled `rabbitmq_delayed_message_exchange` Mnesia plugin (which lacks Raft replication across Quorum nodes and is absent from `rabbitmq:4-alpine`).

### 4.3 Reliability Cost (`R-D` `per-message` vs. `batched` vs. `noConfirm + noAck`) & 2-Replica Scale-Out
- **Why `R-D-noack-pg` (`163.98 wf/s`, `247.58 ms` p99) and `R-D-batched-pg` (`145.33 wf/s`, `248.76 ms` p99) offered zero speedup on PG 18:**
  `app` is CPU-saturated (`101–102%` CPU) executing PG + `PrismaSagaStore` transactions, not AMQP roundtrips. Disabling confirms/acks (`R-D-noack-pg`) yields zero throughput gain on PG 18 while **`R-D-batched-pg`'s `1 ms` batch-confirm window adds `~3 ms` across 3 steps**, pushing p99 up `+91.6 ms`.
- **Empirical `kill -9` proof of `noAck: true` loss:**
  In `unackedCrashProof`, every workflow was paused mid-`Step2PersistChirp` (`holdBeforeAckMs: 1200`), explicitly detected via `/worker/stats` (`detectedMidStep2: true`), and hit with `docker kill -s KILL`:
  - `R-A`, `R-B`, `R-C-redis`, `R-C-kv`, `R-D-batched`: **100% recovered** (`finalStatus: "completed"`, `attempts: 2`, `leakedQuota: 0`, `566–768 ms` restart recovery).
  - **`R-D-noack-pg` (`noAck: true`)**: **PERMANENTLY LOST** the in-flight message on `kill -9` (`finalStatus: "running"`, `attempts: 1`, timed out at `4,371.79 ms`) because RabbitMQ deleted the message upon dispatch.
- **2-Replica Competing Consumers (`R-D-2replica-pg`):**
  - Throughput increased **`+21.8%`** (`173.05` -> `210.72 wf/s`, `632.15 tr/s`) despite `replica-1` (`1` vCPU) still handling 100% of HTTP ingress, initial PG insert, `Step1` publish, and `Step3` reply wait.
  - Across `120` concurrent fan-out workflows (`360` steps), RabbitMQ round-robined **`178` steps (`49.4%`) to `replica-1`** and **`182` steps (`50.6%`) to `replica-2`** (`58` vs `62` finalizations).
  - When `worker-2` (`replica-2`) was killed (`docker kill -s KILL`) mid-`Step2PersistChirp`, RabbitMQ detected TCP EOF and redelivered the unacked step to `replica-1` in **`1.12 ms`** (`attempts: 2`, `finalStatus: "completed"`, `leakedQuota: 0`)!

---

## 5. `#2543` Architectural Analysis: Outbox vs. AMQP Publisher Confirms vs. Erlang RAM Tax

GitHub issue **`#2543`** (*"feat(sagas): atomically persist and recover scheduled and cascaded effects"*, follow-up to `#2159` and `#2499`) asks how NetScript should durably persist and dispatch scheduled/cascaded saga effects after a transition commits. Comparing the three architectures:

1. **Why AMQP `confirmChannel` does NOT solve `#2543`:**
   - `#2499` made `(appliedKey, stateEnvelope, correlation, transitionHistory)` atomic inside one DB/KV commit (`PrismaSagaTransitionStore.commitTransition` / `KvSagaStore`), explicitly noting in `packages/plugin-sagas-core/README.md`: *"Scheduled and cascaded effects still dispatch after the transition commit. Recovery across a crash in that later window requires the separate `SagaOutboxPort` dispatcher follow-up tracked by #2159."*
   - If a process crashes (`kill -9` or OOM) **after PG `COMMIT` and before AMQP `basic.publish`**, `confirmChannel` never even received a frame to confirm. Thus `#2543` **still requires same-commit effect intent persistence (`netscript_command_outbox` / `SagaOutboxPort`)** on KV, Redis, and PG regardless of whether the downstream transport is RabbitMQ, Redis, or in-process!
   - *(Note: In our S3 choreography prototype, worker steps published the next AMQP step **before** calling `ack.ack()` on the previous AMQP message. That prevents loss on mid-step crashes via upstream redelivery, but only works when triggered by an already-queued broker message—it cannot protect the initial HTTP `POST -> PG commit -> AMQP publish` edge without a PG transactional outbox.)*
2. **Where RabbitMQ helps *downstream* of `#2543`'s outbox relay:**
   - Once `#2543`'s fenced relay drains persisted intents from `netscript_command_outbox` / KV outbox, `RabbitMqSagaTransport` provides:
     - **Immediate unacked failover (`1.12 ms` in 2-replica `R-D`)** vs. `60,000 ms` idle polling in `NetScriptRedisTransport` (`packages/plugin-sagas-core/src/transports/redis-transport.ts`) and broken un-reclaimable per-UUID processing lists in `GarnetListTransport` (`N9` in repo audit).
     - **Broker-native delayed scheduling** via DLX+TTL queues (`0` external plugins, survives app `kill -9`).
     - **Competing consumer fan-out** (`49.4% / 50.6%`) across multi-replica worker deployments.
3. **The Erlang RAM Tax vs. PG/Redis Outbox:**
   - NetScript's single-node/small-cluster sweet spot (`netscript-s3-postgres`: `200.84 MiB` whole RAM; `netscript-s3-kv`: `136.40 MiB` whole RAM) stays lean by avoiding JVM/Go/BEAM orchestrator sidecars (Temporal adds `208.79 MiB` sidecar RAM -> `407.79 MiB` whole).
   - RabbitMQ's Erlang BEAM runtime adds **`113–166 MiB` RAM** and **`175.22 MB` image** (total `329.21 MiB` on `R-A`, `269.91 MiB` on `R-C-redis`).
   - Therefore: **finish `#2543` on PG (`netscript_command_outbox` + fenced relay), Redis, and Deno KV first** (preserving `0` new required sidecars and `136–201 MiB` RAM). Then expose `RabbitMqSagaTransport` (`amqplib@2.4.3`, with `noDelay: true`, `ConfirmChannel`, Quorum `x-acquired-count` support, and DLX+TTL scheduling) as an **opt-in transport adapter** (and replace or retire the unwired `N9` transports and `@fedify/amqp` overlap in `@netscript/queue`) for multi-replica RabbitMQ workloads.

---

## 6. Reproducibility & Verification Commands

All checks ran against `DOCKER_HOST=tcp://framework-bench-dind:2375` with `spike-rabbit-*` containers cleaned up on exit:

```bash
# Typecheck all spike modules, probes, tests, and harness
cd /home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/rabbitmq-sagas
deno check src/*.ts harness/run-spike.ts tests/rabbitmq_transport_test.ts probes/fit_test.ts

# Protocol/TLS/Library Fit Probe + RabbitMqSagaTransport Integration Tests (6/6 passed)
# (requires RABBITMQ_URL & RABBITMQ_TLS_URL against rabbitmq:4-alpine)
deno test --allow-all probes/fit_test.ts tests/rabbitmq_transport_test.ts

# Full 7-target Track S3 Benchmark (wrapped in with-bench-lock.sh)
/home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/with-bench-lock.sh \
  deno run --allow-all harness/run-spike.ts --all --mode full
```
