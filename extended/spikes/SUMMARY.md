# NetScript Architecture Benchmark Spikes — Executive Synthesis & Roadmap (`2026-12`)

**Date:** 2026-12-03
**Branch:** `spikes/2026-12-architecture` (off `main` @ `47538f7`)
**Environment:** `DOCKER_HOST=tcp://framework-bench-dind:2375` (`1 vCPU` `--cpus=1.0 --cpuset-cpus=2` pinned app containers, Deno `2.9.8`, Node `24.20.0`, Bun `1.4.5`, Ant `v17.0.2f2c03cb.0`, PostgreSQL `18`, MySQL `8.4`, Redis `7`, Garnet `2.2.14`, RabbitMQ `4.4.1`)

## Governing Policy: DX & Security First

1. **Zero-tradeoff performance wins** (caching verified hashes, skipping noop OTel allocations, upgrading patch dependencies, batching SQL via `unnest`, partial outbox indexes, compiled Fresh 3 `.output/`) change defaults immediately.
2. **Any optimization with a DX, security, or protocol-compatibility trade-off stays strictly opt-in / opt-out:**
   - `CORSPlugin` and `ZodSmartCoercionPlugin` remain `true` by default permanently inside `wireRpc` (no `0.1.0` default flip).
   - HTTP/2-safe `ReadableStream` SSE remains the permanent default (`Deno.TcpConn` chunked SSE in `@netscript/plugin-streams-core` is strictly opt-in for plain HTTP/1.1 internal listeners).
   - Zod 4 (`@netscript/contracts`) remains default; TypeBox `Compile()` (`@netscript/contracts/typebox`) is strictly opt-in for 100 KB+ batch payloads.
   - `PrismaPg` (`pg@8.23.1`) remains default for Prisma ORM/migrations; `postgres@4.2.0` (`@netscript/database/pg-fast`) is strictly opt-in for raw hot SQL paths.
   - Stage 2 Rust FFI Tokio SSE hub (`libspike_native.so`) is **permanently dropped** as distribution/FFI overkill given pure-TS `-70.2%` SSE memory gains.

---

## 1. All 7 Spike Lanes at a Glance

| Lane | Topic & Verdict | Key Measured Evidence (`1 vCPU` DinD) | Report & Summary |
| :--- | :--- | :--- | :--- |
| **1. `prisma8`** | Prisma 8 RC (`8.0.0-rc.27`/`rc.38`, re-verified `rc.28`/`rc.39`) — **`WAIT` (`#313`)** | Solves Deno patching (`0` patches) + `3.99×` 100-row bulk (`388.05` vs `97.35` RPS; `sql.insert` `407.87`); `@prisma/orm-mysql` now exists. **However:** `3.32×` slower S9 PK (`2,225.76` vs `7,397.57`), `2.84×` Phase C ceiling collapse (`323.8` vs `919.9` clean RPS; `787.2` vs `656.4 MiB`), `2.74×` S9 RAM (`485.3` vs `177.0 MiB`), `2.12×–2.99×` slower cold starts, `2.38×` slower `deno check` (`2,213.3` vs `930.3 ms`), `defineContract()` breaks `isolatedDeclarations`, and `526` RC breaking items (`rc.1 -> rc.27`). | [`prisma8/REPORT.md`](./prisma8/REPORT.md) · [`summary.json`](../../results/spikes/prisma8/summary.json) |
| **2. `mikroorm`** | MikroORM v7.2.13 (`kysely`, PG 18 & MySQL 8.4) — **`SKIP`** | Pure ESM compiles cleanly (`185–186 MB` AOT, lower RAM `257.7` vs `645.0 MiB`), **but** UoW PK is `3.17×–3.50×` slower (`2,334`/`2,124` vs `7,398`/`7,431`), Lean `em.qb()` loses PK `-32.5%` to `-35.3%` and 20m PG `ramp` `-35.7%` (`808.8` vs `1,258.6` RPS), `deno check` is `1.70×` slower (`1,582–1,602 ms`), `defineEntity` needs duplicate types for `isolatedDeclarations`, and `dropTables: true` lacks RFC 0006 space/plan safety. | [`mikroorm/REPORT.md`](./mikroorm/REPORT.md) · [`summary.json`](../../results/spikes/mikroorm/summary.json) |
| **3. `effect-orpc2`** | Effect `4.2.0` + oRPC v2 (`#2671`/`#2672`/`#2738`) — **`GO` Stage A** | Stage A (`Effect HttpRouter` + `oRPC v2` + `Zod 4` + zero-copy `HttpServerResponse.raw`) lifts S8 Protected **`7,809.24 RPS`** (`2.38×`, `90.08%` retention, `510 µs` overhead), S2 3-hop uncached BFF **`4,502.88 RPS`** (`9.39×`, `2.77 ms` p50), and `41.56 ms` `deno check` median. Keep Stage B1 (`@orpc/effect`: `5,397.70` S8, `2,402.92` S2) opt-in only. | [`effect-orpc2/REPORT.md`](./effect-orpc2/REPORT.md) · [`summary.json`](../../results/spikes/effect-orpc2/summary.json) |
| **4. `rabbitmq-sagas`** | Part 1 RMQ (`SKIP` `@saga-bus/*`) + Part 2 `sagas-core-native` — **`GO` Single-CTE PG + `@netscript/queue`** | `@saga-bus/core` has `0` `.ts` imports in NetScript (only 2 manifest lines). Single-CTE PG (`pg-cte-inproc`) hits **`624.72 wf/s`** (`2.90×` NetScript `215.66`, `181.46 MiB` RAM, zero sidecars, `0` leaked quota); Redis Streams `382.05 wf/s` (`552.63 ms` failover); Garnet `2.2.14 --lua` `354.17 wf/s` (`2r` `+5.8%`, `garnetFallbackUsed: false`, fixes bug `N9`); RMQ Classic `2r` `369.45 wf/s` (`132.63 ms` failover, `+106.6 MiB` Erlang RAM); PG `LISTEN/NOTIFY` `240.80 wf/s` (`175.80 MiB`, zero sidecars). | [`REPORT.md`](./rabbitmq-sagas/REPORT.md) · [`REPORT_PART2.md`](./rabbitmq-sagas/REPORT_PART2.md) · [`part2-summary.json`](../../results/spikes/rabbitmq-sagas/part2-summary.json) |
| **5. `fresh3-vite8-nitro`** | Fresh 3 + Vite 8.4.1 + Nitro `3.0.261103-rc` — **`GO` Owned Fork RFC** | Clean build **`21.45×` faster** (`1,005.01 ms` vs `21,556.97 ms`), `-68.4%` peak container RAM (`598.10 -> 188.90 MiB`; raw Nitro `132.90 MiB`), `-60.3%` image (`443.10 -> 175.88 MB`), `2.03×` cold start (`343.11 ms`), raw Nitro **`966.90` SSR RPS** (`2.03×`), `100/100` LH, `9,244.09` 3-hop `serverFetch()` (`3.20×` Deno / `5.62×` Node). Owned `@netscript/fresh-runtime` fork fixes alpha's double render, `render()` vs `hydrate()`, streaming, `RouteConfig`, and `#2623–#2625/#2647`. | [`fresh3-vite8-nitro/REPORT.md`](./fresh3-vite8-nitro/REPORT.md) · [`summary.json`](../../results/spikes/fresh3-vite8-nitro/summary.json) |
| **6. `optimized-native`** | V8 `--cpu-prof` + Pure-TS vs Rust FFI/WASM — **`GO` Pure-TS (`0.0.11`)** | >80% of gap is pure TS: uncached `hashSubject`/static auth (`40.05%`), `@hono/otel` noop (`26.12%`), `wireRpc` plugins (`27.07%`), `c.req.json()` (`28.14%`), `postgres@4.2.0` (`19,100.61` PK), `unnest` bulk, partial `command_outbox_due`, singleflight, `Deno.TcpConn` SSE (`18.98 MiB/1k`, `-70.2%`), TypeBox `1.4.7` 100 KB (`1,783` RPS), compiled Stage 3 `1,200 RPS` / `79.56 MiB` idle. **Block:** `hono@5-rc` & `ioredis@6.1.1` (`-18.2%` GET regression). | [`REPORT.md`](./optimized-native/REPORT.md) · [`IMPLEMENTATION_PLAN.md`](./optimized-native/IMPLEMENTATION_PLAN.md) · [`summary.json`](../../results/spikes/optimized-native/summary.json) |
| **7. `fly-leaf-ant`** | `@ltgc/fly-leaf@0.0.5` + Ant `17.0.2f2c03cb.0` — **`SKIP` Fly Leaf / `GO` `@netscript/runtime`** | Fly Leaf preloaders crash at startup on Node 24 / Bun 1.4 / Ant 17 (`EXIT=1`), inflict `-44.3%` Deno HMAC hit, omit `Deno.errors`/`watchFs`/`openKv`/`serve`, pull `LGPL-3.0-only` copyleft. Own Apache-2.0 `@netscript/runtime` + `srvx` (`Deno 2.9` + `Node 24` + `Bun 1.4` Tier-1). Ant (`14.81 MB`, `141.6 ms`, `23,090` Ping RPS) drops `AsyncLocalStorage` across `await`/`setTimeout` -> experimental passive monitoring only. | [`fly-leaf-ant/REPORT.md`](./fly-leaf-ant/REPORT.md) · [`netscript-audit.json`](./fly-leaf-ant/netscript-audit.json) · [`summary.json`](../../results/spikes/fly-leaf-ant/summary.json) |

---

## 2. Prioritized NetScript Adoption Roadmap

### A. Immediate Target (`0.0.11` — Pure-TS Performance Epic `#2772` & `#2736`)

Zero-break / opt-in pure TypeScript improvements proven in Lane 6 + Lane 1/4:

1. **Auth hot-path cache (`#2762`, PR `#2767`):** Bounded subject-hash cache, pre-hashed/pre-frozen static credentials (`node:crypto` sync `timingSafeEqual`), and opt-in `createCachedAuthenticator` with synchronous token/subject revocation (`3,286 -> 22,341 RPS`, `70 µs` overhead).
2. **Noop OTel guard + `wireRpc` opt-outs + pins (`#2763`, PR `#2768`):** Short-circuit `@hono/otel` and oRPC `TracingPlugin` when telemetry is disabled (`-26.12%` CPU), add opt-out `cors`/`smartCoercion` flags (keeping `true` defaults), expose `@netscript/service/http` fast JSON body helper, and pin `@hono/hono@4.13.23` + `rou3@1.0.0`.
3. **Webhook HMAC `CryptoKey` cache (`#2764`, PR `#2769`):** Hoist `crypto.subtle.importKey` / `node:crypto` HMAC path (`6,535 -> 14,796 RPS`).
4. **PostgreSQL & MySQL `0.0.11` wins (`#2765`, PR `#2773`, plus `#2736`):** Batch `unnest` outbox/audit inserts, partial `command_outbox_due` index, opt-in `@netscript/database/pg-fast` (`postgres@4.2.0`, `19,101` PK RPS, PgBouncer transaction-mode toggle), while keeping `PrismaPg` (`pg@8.23.1`) default and finishing `#2736` MySQL/Postgres Prisma 7 adapter fixes.
5. **Singleflight + Worker pool + `reusePort` cluster (`#2766`, PR `#2774`):** `@netscript/kv/singleflight` stampede coalescer, real Web Worker isolate pool (`job-runner-pool.ts`, `5.25 ms` `/up` jitter), and opt-in `ServeOptions.cluster`.
6. **CLI compile, `NOFILE` / cgroup V8 & `--cached-only` (`#2735`, PR `#2775`):** Cgroup-aware V8 heap sizing, worker `--include` propagation, `--cached-only` / `NOFILE` hygiene (`79.56 MiB` compiled idle RAM).
7. **Opt-in HTTP/1.1 `Deno.TcpConn` SSE (`#2770`, PR `#2778`):** `18.98 MiB/1k` (`-70.2%` RAM) isolated behind plain HTTP/1.1 internal proxy listener; HTTP/2-safe `ReadableStream` remains permanent default.
8. **Opt-in TypeBox validator (`#2771`, PR `#2779`):** `@netscript/contracts/typebox` (`typebox@1.4.7` `Compile()`, `1,783 RPS` at 100 KB, `+42%` over Zod 4, `+10%` over Rust); Zod 4 remains permanent default.
9. **Explicit Dependency Blocks (`0.0.11`):** Do **NOT** upgrade `ioredis` to `6.1.1` (`#2446`, `-18.2%` GET / `-12.1%` pipeline regression vs `^5.11.1`) or `hono` to `5.0.0-rc.1`.

### B. `0.1.0` Architecture Epics

1. **Fresh 3 + Unified Web Runtime (`rfcs/0000-fresh3-unified-web-runtime.md`, `epic:web-runtime`, `#823`, `#2623–#2625`, `#2647`, `#2444`):**
   - House MIT-attributed Fresh 3 fork in `@netscript/fresh-runtime` (`Vite 8.4.1`, `Nitro 3.0.261103-rc`, `Preact 11.2.0`, `rou3@^1.0.0`), fix all 5 alpha defects + Navigation API issues, and ship standalone `.output/` (`deno-server` canonical, `node-server` portable) + codemods.
2. **Multi-Runtime Architecture (`rfcs/0000-multi-runtime-architecture.md`, `#2602`):**
   - Clean-room Apache-2.0 `@netscript/runtime` (`Archetype 2` adapters for `Deno 2.9.8+`, `Node 24.20+ LTS` via `srvx`, `Bun 1.4+`), `erasableSyntaxOnly: true` across all 39 workspace members, `F-20` Deno-global boundary ratchet, `deno pack` CI verification, and fail-closed `assertTier1Capabilities()` / KV defaults.
3. **Effect HTTP + oRPC v2 (`#2671`, `#2672`, RFC `0013`):**
   - Adopt Lane 3 **Stage A** (`Effect HttpRouter` + `oRPC v2` + `Zod 4` + zero-copy `HttpServerResponse.raw` + `createRouterClient` direct in-process BFF), keeping `@orpc/effect` (Stage B1) strictly opt-in.
4. **Sagas & Queue Native Consolidation (`#2543`):**
   - Delete unused `@saga-bus/core` from `packages/plugin-sagas-core/package.json` & root `deno.json`; implement Single-CTE PG `SagaTransitionStore` + transactional `#2543` outbox (`215.66 -> 624.72 wf/s`), fix Garnet `N9` via attempt-fenced Lua, unify `plugin-sagas-core` transports over `@netscript/queue` (Redis Streams `382 wf/s`, Garnet Lua `354 wf/s`, PG `LISTEN/NOTIFY` `241 wf/s`), and offer external `AMQP_URL` RabbitMQ (`amqplib@2.4.3`, `noDelay: true`, `ConfirmChannel`) as an opt-in multi-replica enterprise option without adding RabbitMQ to default Aspire containers.

### C. Post-`0.1.0` / Upstream-Wait Items

- **Prisma 8 (`#313`):** Hold migration until Prisma 8 reaches GA, resolves read/`.include()` microtask & `structuredClone`/`Object.defineProperty` CPU/memory overhead + `@prisma/orm-toolchain` runtime peer bloat + `defineContract()` `isolatedDeclarations` (`TS9010`/`TS2883`) + baseline type-check cost (tracked alongside `prisma/orm#30928`, `#31161`/`#31162`, and two newly drafted upstream bug reports).
- **Ant Edge Runtime Tier-1 Promotion:** Passive nightly CI monitoring only until Ant passes the 4-part Promotion Gate (primarily `AsyncLocalStorage` preservation across `await` and timers).

### D. Explicitly Skipped / Dropped

- **MikroORM v7 (`mikroorm`):** `SKIP` (`-32%` to `-35%` slower Lean PK / 20m `ramp` vs Prisma 7, slower `deno check`, `dropTables` migration gap).
- **`@saga-bus/*` (`rabbitmq-sagas` Part 1):** `SKIP` (unused in `.ts`, unconfirmed channel, broken `delayMs`, `27` npm deps).
- **`@ltgc/fly-leaf` (`fly-leaf-ant`):** `SKIP` (startup crash outside Deno, `-44.3%` Deno HMAC regression, missing core APIs, `LGPL-3.0-only` dependency chain).
- **Stage 2 Rust FFI SSE Hub (`optimized-native`):** Dropped as packaging/maintenance overkill in favor of opt-in pure-TS `Deno.TcpConn` SSE (`-70.2%` RAM) and keeping HTTP/2-safe `ReadableStream` default.
