# NetScript Performance & Native Integration Implementation Plan

**Companion Benchmark Report:** [`REPORT.md`](file:///home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/optimized-native/REPORT.md)  
**Consolidated Benchmark Data:** [`results/spikes/optimized-native/summary.json`](file:///home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/summary.json)  
**Audited Codebase:** `/home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/` (read-only `FETCH_HEAD` commit `5593a7978`)

---

## 1. Auth Hot Path (`packages/service/src/auth/`, `http-auth-edge-state.ts`, `auth-middleware.ts`)

### Observed Bottlenecks in `FETCH_HEAD`
1. **Per-request WebCrypto `hashSubject` (`113.09 µs` + `8.18 µs` in V8 CPU profile):**
   - [`packages/service/src/runtime/http-auth-edge-state.ts`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/runtime/http-auth-edge-state.ts#L76-L110): `logHttpAuthDecision()` is awaited on **every** allow and deny inside [`createAuthnMiddleware`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/auth/auth-middleware.ts#L172-L176) and [`createAuthzMiddleware`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/auth/auth-middleware.ts#L245-L249). On every call, `hashSubject()` allocates `new TextEncoder()`, encodes `principal.subject`, runs async `await crypto.subtle.digest('SHA-256', bytes)`, and maps bytes to hex (`L104-L110`).
   - [`packages/service/src/middleware/procedure-auth-audit.ts`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/middleware/procedure-auth-audit.ts#L67-L105) duplicates the exact same uncached async `hashSubject()` for in-process oRPC procedure calls.
2. **Linear `O(N)` double-digest loop on static credentials:**
   - [`packages/service/src/auth/static-credential-authenticator.ts`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/auth/static-credential-authenticator.ts#L214-L254): `authenticate()` iterates over every `[token, principal]` entry and calls `constantTimeCredentialEquals(presented.token, token)` (`L214-L234`), spawning `2 × N` WebCrypto `crypto.subtle.digest('SHA-256', ...)` calls plus `new TextEncoder()` per request. Note `L264-L267` also invokes `deepCloneAndFreezeStringArray` and `deepCloneAndFreezeRecord` (`structuredClone` + recursive `Object.freeze`) on every match!
3. **Uncached JWT / bearer authenticator calls + `runWithServiceMarker` allocations:**
   - `createAuthnMiddleware` (`auth-middleware.ts:113-130`) invokes `options.authenticator.authenticate(...)` and creates a `RequestPrincipalScope` + `brandVerifiedPrincipal` on every request, while [`runWithServiceMarker`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/runtime/http-auth-edge-state.ts#L49-L73) allocates a `new Set<symbol>()` per guarded request.

### Concrete Design & Security Invariants
- **Phase A (`0.0.11`, zero breaking change):**
  1. **Bounded Subject Hash Cache (`4,096` entries FIFO/LRU):** Replace inline `hashSubject()` in `http-auth-edge-state.ts` and `procedure-auth-audit.ts` with a shared `subjectHashCache` (`Map<string, string>` bounded at `4096` entries, reusing a single module-level `TextEncoder`). Even better: when `logger.isLevelEnabled(...)` skips debug/info audit emission, avoid hashing altogether unless audit logging is active.
  2. **Pre-hashed Static Credential Index + Constant-Time Equal + Pre-frozen Principals:** In `createStaticCredentialAuthenticator`, at construction time:
     - Pre-compute `sha256(token)` digests (`Uint8Array(32)`) and pre-build the deeply frozen `Principal` object **once per configured credential** (using `structuredClone`/`freezeInPlace` once at startup instead of `L262-L268` on every request!).
     - At request time, compute `sha256(presented.token)` **once** (via `node:crypto` synchronous `createHash('sha256').update(token).digest()` or cached `WebCrypto`), lookup a bounded `Map<string, readonly { digest: Uint8Array; principal: Principal }[]>` (for constant-time verification without leaking length or early exit: still compare with `timingSafeEqual` on the 32-byte digest against the indexed candidate — or iterate constant-time over fixed small `N <= 8` precomputed digests using synchronous `node:crypto` `timingSafeEqual`, removing all `async` digest promises).
- **Phase B (`0.0.11` opt-in / `0.1.0` default for stateless JWT/API-key authenticators):**
  - Introduce `createCachedAuthenticator(authenticator, options)` (or native support in `@netscript/service/auth`):
    - **Key:** SHA-256 digest of `${scheme}:${token}` (never store raw bearer secrets in plain Map keys for heap-dump safety).
    - **Memory bound:** `maxEntries = 4096` (~`1.5–2 MiB` total heap ceiling including frozen `Principal` objects).
    - **TTL rule (fail-closed):** Cache **only** when `result.ok === true`, `result.responseHeaders === undefined`, `result.setCookies === undefined` (prevents bypassing session rotation / `Set-Cookie` side effects), and `ttlMs = Math.min(options.maxCacheTtlMs ?? 30_000, expiresAtMs - nowMs, options.maxTrustTtlMs ?? 30_000)`. Never cache negative outcomes beyond short anti-DoS windows.
    - **Live Revocation Invariant (`0` stale acceptance):** Attach an explicit `revokeToken(token)` / `revokeSubject(subject)` method + `revokedDigests` bounded tombstone set + `Pub/Sub` subscription hook (`chirper:revoked` Redis channel or SSE hub broadcast) that **synchronously deletes** matching cache entries across all workers and disconnects active stream readers (`reader-session.ts` `handleRevocationSignal`) within `<2 ms` (verified `0.54–1.59 ms` in S8 Stage 2).
- **Effort & Expected Gain:** **1–2 days**; S8 protected throughput `3,286 -> 22,341 RPS` (`+580%`, `70 µs` overhead) in pure TS, and `21,640 RPS` on 100% cache misses with optional Rust FFI JWT verify.

---

## 2. Noop OTel Guard & `wireRpc` Plugin Trimming (`packages/telemetry/`, `packages/service/`)

### Exact Inspection in `FETCH_HEAD`
1. **Always-on Hono OTel wrapper (`26.12%` / `11.72 µs/req` on public routes):**
   - [`packages/service/src/builder/service-builder-impl.ts:164`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/builder/service-builder-impl.ts#L164) unconditionally registers `this.app.use('*', createHonoTracingMiddleware({ serviceName: this.config.name }))`.
   - [`packages/telemetry/src/hono/otel-middleware.ts:50-80`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/telemetry/src/hono/otel-middleware.ts#L50-L80) wraps `@hono/otel`'s `httpInstrumentationMiddleware` inside another async closure calling `setActiveHonoAttributes()` (`trace.getActiveSpan()`) before and inside `finally` — **without** checking [`isTelemetryEnabled()`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/telemetry/src/config/environment.ts#L98-L100).
   - Similarly, [`packages/telemetry/src/orpc/tracing-plugin.ts:216-240`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/telemetry/src/orpc/tracing-plugin.ts#L216-L240) always calls `this.instrumentation.enable()` and `attachRootHandlerInterceptor(...)` allocating closures and attributes even when telemetry is disabled.
2. **Five unconditional oRPC plugins (`27.07%` / `55.63 µs/req` on `wirerpc-200b`):**
   - [`packages/service/src/primitives/handlers.ts:89-144`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/primitives/handlers.ts#L89-L144): `createRPCPlugins()` unconditionally pushes `TracingPlugin`, `ErrorHandlingPlugin`, `LoggingPlugin`, and **`new CORSPlugin()` (`L136`)**.
   - [`handlers.ts:213`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/primitives/handlers.ts#L213): `createOpenAPIHandler()` unconditionally appends **`new ZodSmartCoercionPlugin()`** (`#coerce` walked `3.74%` of self-time in `wirerpc-200b`).
   - Meanwhile, `ServiceBuilder` ALREADY owns its own strict CORS layer via [`withCors()` (`service-builder-impl.ts:172-182`)](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/builder/service-builder-impl.ts#L172-L182), so `CORSPlugin` inside `wireRpc` duplicates `Access-Control-*` header processing on every RPC/OpenAPI response!

### `0.0.11` Zero-Break Fixes vs `0.1.0` Breaking / Opt-In Changes
| Change | Target File(s) | Semver Tier | Rationale / Risk |
| --- | --- | --- | --- |
| **Skip OTel middleware & interceptor when `isTelemetryEnabled() === false`** | `service-builder-impl.ts:164`, `otel-middleware.ts:50-80`, `tracing-plugin.ts:216-240` | **`0.0.11` Zero-Break** | If `OTEL_SDK_DISABLED=true` / no exporter configured at boot (and no custom `activeSpanProvider`), `createHonoTracingMiddleware` returns `(c, next) => next()` or `ServiceBuilder` omits registration; `TracingPlugin.init()` becomes a no-op. Note: support dynamic runtime OTel tests via an opt-in `alwaysAttach?: boolean` or checking `otel-deno.ts:61` (`NoopTracerProvider`) if a test registers a span recorder post-construction! |
| **Bump `hono` `4.13.22 -> 4.13.23` & `rou3` `^0.7.12 -> ^1.0.0`** | `packages/service/deno.json:24-31` | **`0.0.11` Zero-Break** | Drop-in patches; `hono@4.13.23` gave `+29%` on `:id` params (`22,882 -> 29,479 RPS`); `rou3@1.0.0` backs `raw-map-rou3` (`32,412 RPS`). |
| **Add opt-out flags `cors?: boolean` & `smartCoercion?: boolean` on `RPCHandlerConfig` / `RpcWiringOptions`** | `handlers.ts:46-215`, `service-rpc.ts:17-76` | **`0.0.11` Opt-Out** (`true` permanent default) | Flipping `CORSPlugin` or `ZodSmartCoercionPlugin` defaults to `false` would silently break DX (implicit query coercion `?limit=10` and oRPC CORS expectations). Keep **`default: true` permanently** so high-throughput endpoints opt out intentionally (`cors: false, smartCoercion: false` for `+50.7%..+236%`). |
| **DO NOT BUMP `hono@5.0.0-rc.1` or `ioredis@6.1.1`** | Root `deno.json:293`, `packages/service/deno.json` | **Skip / Block** | `hono@5-rc` is pre-release AND measured slower than `4.13.23` across all 3 router shapes (`24.9k / 26.8k / 24.3k` vs `29.1k / 29.5k / 27.3k`). `ioredis@6.1.1` regressed `-18.2%` on `GET` (`22,202` vs `27,158`) and `-12.1%` on `pipe16`, plus triggers Deno `minimumDependencyAge` rejections when newly published. |

- **Effort:** `0.0.11` telemetry guard + Hono/rou3 bump + opt-out flags = **0.5–1 day**.

---

## 3. Request JSON Parsing & Schema Fast Path (`packages/service/`, `packages/contracts/`)

### Inspection & Trade-off
- **Why `c.req.json()` burned `28.14%` (`67.87 µs/req`) at 10 KB:** Hono's `Request` wrapper caches parsed bodies in `#bodyCache` and re-dispatches through `c.req.parseBody`/`text` abstractions, whereas raw `Deno.serve` + `await req.json()` delegates straight to V8's native UTF-8 -> C++ SIMD JSON parser (`simdfast` / V8 `JsonParser`).
  - **Fix:** Inside custom `ServiceBuilder.route()` handlers and hot raw middleware (`service-builder-impl.ts`, `body-limit.ts`), encourage or expose `readJsonFast<T>(c)` (`c.req.raw.json()`, using `c.req.raw` AFTER `withBodyLimit` replaces the bounded stream), saving ~`20–30%` CPU on 10 KB bodies with zero API change when opt-in, or updating `ServiceHandlerContext` helpers in `0.0.11`.
- **Zod 4 Default vs TypeBox (`100 KB+` Opt-In):**
  - Once Hono/OTel wrapper overhead is removed, `zod@4.6.7` hits **`25,782 RPS`** at 200B (`9,080` at 10KB, `1,257` at 100KB) — **faster than Rust `18,480` at 200B and Rust `8,349` at 10KB**! Changing the default contract validator away from Zod 4 is unnecessary breaking churn (`ContractObjectSchema` in `schema-types.ts:85-87` requires `.shape`, and `zod-helpers.ts` / `OpenAPIHandler` tooling depend on Zod 4 JSON Schema).
  - Instead, [`packages/contracts/src/domain/schema-types.ts:17-52`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/contracts/src/domain/schema-types.ts#L17-L52) **already bases `ContractSchema` on Standard Schema (`~standard` v1)** alongside `_input`/`_output` and `parse`/`safeParse`! Providing a tiny opt-in `fromStandardSchema` / `compileTypeBoxSchema` helper (`typebox@1.4.7` `Compile()`, **`1,783 RPS` @ 100KB**, `+42%` over Zod 4 and `+10%` over Rust) lets 100 KB+ batch-ingest procedures swap in TypeBox without breaking `@netscript/contracts` or oRPC StandardSchema compatibility.
- **Effort:** **0.5 day** (`0.0.11`, zero breaking changes).

---

## 4. Postgres Driver (`postgres@4.2.0` vs `pg@8.23.1`), Bulk `unnest`, & Cache-Stampede Coalescing (`#2736`)

### Inspection in `FETCH_HEAD`
1. **Prisma Adapter Lock-In vs Fast Path (`packages/database/adapters/postgres.adapter.ts`):**
   - `PostgresAdapter.getDriverAdapter()` (`L85-L91`) instantiates `new PrismaPg({ connectionString })` from `@prisma/adapter-pg@7.10.1`.
   - Switching Prisma itself from `pg` to `postgres@4.2.0` (`postgres.js`) is **not** a drop-in swap: Prisma v7's `@prisma/driver-adapter-utils` `SqlDriverAdapter` requires implementing a full `pg` -> Prisma `ColumnType` / `SqlResultSet` / `Transaction` bridge (`packages/prisma-adapter-mysql/src/adapter.ts` is 815 lines for MySQL), AND `pg@8.23.1` actually beat `postgres@4.2.0` on `unnest` bulk inserts (`1,325` vs `956 RPS` in `dep-bench`; `1,159` vs `1,017 RPS` in S9 matrix).
   - **Recommended split:** Keep `PrismaPg` (`pg@8.23.1`) for Prisma ORM/migrations, and export **`@netscript/database/pg-fast`** wrapping **`npm:postgres@4.2.0`** (`19,101 PK / 4,694 page / 5,106 jsonb`) as an opt-in lightweight `PostgresFastClient` (implementing `PostgresCommandClient` too!) for hot read/write SQL endpoints (`chirps`, feeds, BFFs).
   - **PgBouncer Transaction-Mode Caveat (CRITICAL):** `postgres@4.2.0` defaults to `prepare: true` (named server-side prepared statements), which achieves our `19.1k PK` throughput on direct Postgres 18 — **but fails with `prepared statement "..." does not exist` under PgBouncer transaction pooling (`pool_mode=transaction`)**. `@netscript/database/pg-fast` MUST expose a `poolingMode?: 'session' | 'transaction'` (or auto-detect `?pgbouncer=true`) that flips `prepare: false` safely when deployed behind transaction-mode PgBouncer.
2. **Row-by-Row Outbox & Audit Loop (`packages/database/src/commands/adapters/postgres-command-rows.ts`):**
   - `appendPostgresCommandAudit` (`L28-L56`) and `appendPostgresCommandOutbox` (`L58-L85`) execute sequential `for (const r of records) { await tx.$executeRawUnsafe('INSERT ... VALUES ($1..$12)', ...); }` inside the transaction! Replacing the loop with single-roundtrip `INSERT INTO ... SELECT * FROM unnest($1::text[], ...)` (like our Stage 3 `db.ts:333-338`) eliminates `N-1` network/driver hops per batch.
3. **Full-Table Outbox Index Bloat (`migration.sql:37` & `relay-store.ts:130-134`):**
   - `CREATE INDEX command_outbox_due ON netscript_command_outbox(available_at);` (`tests/fixtures/command-store/migration.sql:37`, `schema.prisma:68`) indexes **every historical published row**. As rows accumulate, `WHERE published_at IS NULL AND terminal_at IS NULL AND available_at <= $1` degrades rapidly (observed in Stage 3: `1,800 RPS` -> `800 RPS` once published rows accumulated!).
   - **Fix:** Replace with a partial covering index:
     ```sql
     CREATE INDEX command_outbox_due ON netscript_command_outbox (available_at, id)
       WHERE published_at IS NULL AND terminal_at IS NULL;
     ```
     Update `schema.prisma` / migration generators + `saga-command/schema-conformance.ts.template` accordingly (`0.0.11` migration advisory + `0.1.0` default generated DDL).
4. **Singleflight Cache-Stampede Coalescing for Write-Heavy Feeds (Stage 3 Finding):**
   - Stage 3 proved why `4-vCPU` `reusePort` cluster hit a `1,200 RPS` ceiling (`1,600 RPS` failed at `p99=235.1 ms`): incrementing `list_gen` on every `POST` (`240 writes/s`) collapsed cache hit rate to `45.3%`, slamming PG18 with concurrent uncached `COUNT(*) + JOIN` misses.
   - **Fix:** Add an in-process singleflight coalescer (`Map<cacheKey, Promise<T>>`) + optional stale-while-revalidate soft TTL (`100–250 ms` jittered coalesce or write-coalesced generation bump) in `@netscript/cache` / service read-through helpers, eliminating thundering-herd PG scans per isolate.
- **Effort:** `unnest` + partial index DDL (**1 day**, `0.0.11`); `@netscript/database/pg-fast` + PgBouncer toggle + singleflight helper (**2–3 days**, `0.0.11` additive).

---

## 5. SSE Socket Memory Engineering (`packages/plugin-streams-core/`, `plugins/streams/`)

### Inspection in `FETCH_HEAD`
- [`plugins/streams/services/src/proxy-headers.ts:90-120`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/plugins/streams/services/src/proxy-headers.ts#L90-L120) (`restreamUpstreamBody`) creates a fresh `new ReadableStream<Uint8Array>` wrapping every upstream `fetch` reader; [`packages/plugin-streams-core/src/application/proxy/reader-session.ts:459-489`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/plugin-streams-core/src/application/proxy/reader-session.ts#L459-L489) creates another `new ReadableStream<Uint8Array>` with per-socket timers, closures, and `AbortSignal` listeners — causing `67.32 MiB / 1k` sockets.

### Critical Comparison: Pure TS `Deno.TcpConn` vs Rust FFI Tokio Hub
| Dimension | Pure-TS `Deno.TcpConn` Chunked Writer (`pure-ts-rawtcp`) | Rust FFI Tokio Broadcast Hub (`rust-ffi-hub`) |
| --- | --- | --- |
| **Memory per 1k sockets** | **`18.98–20.08 MiB/1k`** (`-70.2%` vs NetScript `67.32`) | **`11.00–11.07 MiB/1k`** (`-83.7%`, `2.4×` leaner than Rust baseline) |
| **Sustained ev/s @ 1k / 2.5k** | `39,004` @ 1k / `44,617` @ 2.5k (`p99=457.9 ms` @ 2.5k) | **`62,608` @ 1k** / `42,488` @ 2.5k (`p99=179.7 ms` @ 2.5k) |
| **Router / Hono Compatibility** | **Cannot** return a `Response` from Hono `app.fetch`; requires raw `Deno.listen` TCP listener (no `Deno.serve`) before Hono middleware | Runs dedicated Tokio `TcpListener` inside native threadpool (`sse_hub_start`) forwarding non-stream HTTP to upstream Hono/Deno port |
| **TLS / HTTP/2 ALPN / Edge Proxies** | **Breaks on HTTP/2 ALPN** (`service-listener.ts:116` auto-negotiates H2 when TLS cert/key set -> raw HTTP/1.1 chunked bytes corrupt H2 frames!). Plain HTTP/1.1 behind Nginx works with `X-Accel-Buffering: no`. | Plain HTTP/1.1 behind TLS-terminating Nginx/Envoy works identically; direct TLS/H2 termination in Rust would require adding `rustls`/`hyper` (`+2 MB` binary). |
| **Fresh / Nitro v3 Portability** | **Not portable** (`Deno.listen` + `Deno.TcpConn` are Deno-specific; breaks Nitro v3 Node/Cloudflare/Edge presets) | **Not portable** (`Deno.dlopen` server-only, Linux/macOS/Windows x64/arm64 native binaries; breaks Cloudflare/browser) |
| **Distribution & Safety** | **0 binary distribution** (`0` FFI risk, standard JSR TS package) | High ops/distribution tax (`.so`/`.dylib`/`.dll`, `--allow-ffi`, `catch_unwind` FFI ABI barrier) |

### JSR + `deno compile` Distribution Mechanics for Optional Rust FFI
Because JSR (`jsr.io`) packages **only** distribute TypeScript/JS/WASM source (no prebuilt native shared libraries inside JSR tarballs), an optional `@netscript/streams-ffi` or `@netscript/native-sse` companion must work via:
1. **Packaging & Integrity:** Publish platform binaries (`libnetscript_sse-<target>.so|.dylib|.dll` + `.sha256` manifest) as GitHub Release assets per tag; resolve via:
   - explicit `NETSCRIPT_NATIVE_SSE_LIB=/app/libspike_native.so` env var (for Docker multi-stage images — zero runtime network fetch!), OR
   - `netscript compile --target` bundling the `.so` via `--include`, OR
   - lazy cache fetch on explicit opt-in (`postinstall` / `netscript install-native`) verifying SHA-256 against the pinned package constant into `$DENO_DIR/netscript-native/<version>/`.
2. **Runtime & Fallback:** Guard `Deno.permissions.querySync({ name: 'ffi' })` and `try { Deno.dlopen(...) }`; fall back silently to pure-TS `Deno.TcpConn` (plain HTTP/1.1 listener behind proxy) or `ReadableStream` (HTTP/2 / non-Deno Nitro v3 runtime).
3. **Architecture Placement:** Best deployed **inside `plugins/streams/services/src/service.ts:115`** (`createStreamsServer` already runs a separate loopback server behind `createStreamsProxyHandler`!) — isolating `Deno.TcpConn` / Rust hub on plain HTTP/1.1 behind Hono/Nginx without polluting `ServiceBuilder`.
- **Effort:** Strictly opt-in pure-TS `Deno.TcpConn` fanout hub inside `plugins/streams` internal HTTP/1.1 listener (**3–4 days**, `0.0.11` opt-in, **HTTP/2-safe `ReadableStream` remains permanent default**). Stage 2 Rust FFI SSE hub is **dropped** (overkill given pure-TS `-70%` RAM win without binary distribution).

---

## 6. Portable WASM (`S6`) vs Native FFI (`S5`, `rfcs/0000-rust-workers-integration.md`, `#2738`)

1. **S6 Webhooks (`wasmbuild` vs Pure TS):**
   - Pure-TS cached `WebCrypto` (`13,633 RPS`) and `node:crypto` `createHmac` + `timingSafeEqual` (`14,796 RPS`) **already beat the Rust native S6 baseline (`13,389 RPS`)** with zero build steps!
   - `spike_wasm.wasm` (`153 KB`) adds `+11%` (`16,437 RPS`) cleanly without `--allow-ffi` (WASM can be base64-inlined by `wasmbuild` into JSR-publishable TS!), **but** maintaining a Rust-to-WASM toolchain for `+11%` on a path where pure TS already beats Rust is low ROI. **Verdict: Ship cached `node:crypto`/`WebCrypto` pure TS in `0.0.11`; defer `wasmbuild` webhook module.**
2. **S5 Background Workers (`plugins/workers/worker/job-runner-pool.ts`, `#2738`, RFC 0000):**
   - `job-runner-pool.ts:11-36` explicitly documents `poolSize` and `workerUrl` as `@deprecated Reserved for a future isolate pool; the in-process runner ignores this value`, wrapping single-isolate `InProcessJobRunner` (`RFC 0000` L41–50 verified).
   - **Step 1 (`#2738`, Pure TS `Worker` isolate pool + `reusePort` HTTP Cluster):**
     - Implement real `new Worker(..., { type: 'module' })` pool inside `job-runner-pool.ts` (giving `345.83 jobs/s` and **`5.25 ms` `/up` p99 jitter** with OOM/hang isolation and zero native binaries).
     - Add `cluster?: { workers: number }` to `ServeOptions` in [`service-listener.ts:119-121`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/service/src/builder/service-listener.ts#L119-L121) using `Deno.serve({ reusePort: true })` (requires `--unstable-net` on Deno 2.9.8 and worker script `--include` in `compile-runner.ts`). **Only enable on CPU-bound/singleflight-safe services** (Stage 3 proved DB-bound services without singleflight only triple RAM from `164 -> 497 MiB` without raising max RPS).
   - **Step 2 (Optional `RFC 0000` Tier 2 Native Compute Kernel):**
     - For heavy CPU user jobs (`>1 ms`, e.g., image/video/cryptography kernels), `nonblocking` Rust FFI achieves **`430.17 jobs/s` (`+24%` over TS isolate pool, beating Rust native `419.80`)**, while `wasmbuild` inside Web Workers (`349.32 jobs/s`, `4.18 ms` `/up` p99) gives safe sandboxed compute without `--allow-ffi` when arithmetic-bound. Keep `nonblocking` FFI opt-in per consumer recipe (`RFC 0000`), not a core framework runtime dependency.
- **Effort:** Real `WorkerPool` Web Workers + `reusePort` `ServeOptions` (**3–4 days**, `#2738` -> `0.1.0` / opt-in `0.0.11`).

---

## 7. `netscript compile` & CLI Packaging (`#2735`, `packages/cli/`)

### Inspection in `FETCH_HEAD`
- [`compile-bundler.ts:35`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/cli/src/kernel/adapters/deploy/compile/compile-bundler.ts#L35) & [`compile-runner.ts:103-174`](file:///home/agent/projects/netscript/worktrees/rfc-fresh3-web-runtime/packages/cli/src/kernel/adapters/deploy/compile/compile-runner.ts#L103-L174) already strip `@prisma/client` engine bloat via `deno bundle` + `nodeModulesDir: "none"` + `--no-lock` (`~879 MB -> ~97 MB`), and `v8-profiles.ts:45-64` passes `--single-threaded`, `--optimize-for-size`, `--no-sparkplug`, `--max-old-space-size=256`.
- **Three verified gaps (`#2735` + Stage 3 reproduction):**
  1. **Zero `ulimit` / `cgroup` awareness:** `grep` across `packages/cli/src` found **0** references to `ulimit`, `nofile`, or `cgroup`. High-concurrency SSE/HTTP binaries hit default `1024` FD limits, and fixed `--max-old-space-size=256/512` ignores Linux container cgroup memory limits (`memory.max` -> OOMKill before V8 GCs, or overly cramped worker heaps on 4 GiB containers).
  2. **24h `minimumDependencyAge` cold-boot failure & runtime registry polls:** `compile-runner.ts` and `generate-service-deno-json.ts` do **not** bake `--cached-only` / `"minimumDependencyAge": 0` into runtime container `CMD`s (`generate-register-services.ts:76` passes `--minimum-dependency-age=0` in Aspire dev, NOT prod `CMD`). In Stage 3, `deno run` inside `denoland/deno:2.9.8` initially crashed on `ioredis@6.1.1` due to Deno 2.9.8's default 24h age policy until `--minimum-dependency-age=0 --cached-only` was added (which also dropped source cold start to `718–772 ms` p50).
  3. **Web Worker `--include` wiring:** When services or `plugins/workers` use `new Worker(new URL('./worker-entry.ts', import.meta.url))` or `reusePort` clusters, `compileTarget()` (`compile-targets.ts` / `compile-runner.ts:153`) must auto-populate `target.include` with the worker entrypoint (plus any declared `lib*.so` native assets) — verified in Stage 3 (`compiledFootprint`: **`79.56 MiB` idle RAM vs NetScript `226.25 MiB`, `p99=18.56 ms` @ 1,200 RPS 1-vCPU**).
- **Effort:** **2–3 days** (`0.0.11` CLI + Aspire/Compose deploy template updates for `#2735`).

---

## Tiered Implementation Roadmap Matrix

| Priority Tier | Vector & Change | Exact Files (`rfc-fresh3-web-runtime`) | Effort | Expected Gain (Measured) | Breaking Impact | Packaging Req |
| --- | --- | --- | --- | --- | --- | --- |
| **`0.0.11` Quick Win** | **Noop OTel short-circuit** (`isTelemetryEnabled()` guard in Hono middleware & oRPC `TracingPlugin`) | `packages/service/src/builder/service-builder-impl.ts`, `packages/telemetry/src/hono/otel-middleware.ts`, `packages/telemetry/src/orpc/tracing-plugin.ts` | **0.5 d** | Eliminates **`26.12%` (`11.7 µs/req`)** empty-route overhead | **None** | Pure TS (`none`) |
| **`0.0.11` Quick Win** | **Subject hash cache + Static credential pre-hash & pre-freeze** (kill per-req `hashSubject` & `O(N)` digests) | `packages/service/src/runtime/http-auth-edge-state.ts`, `packages/service/src/middleware/procedure-auth-audit.ts`, `packages/service/src/auth/static-credential-authenticator.ts` | **1 d** | Saves **`~121 µs/req`** (`40.05%` + `2.90%` self-time) on static/audited routes | **None** | Pure TS (`none`) |
| **`0.0.11` Quick Win** | **Stateless Bearer/JWT LRU+TTL Cache + Live Revocation Hook** (`createCachedAuthenticator` opt-in / S8 fast path) | `packages/service/src/auth/` (new cache wrapper + `auth-middleware.ts` revocation integration) | **1.5 d** | S8 Auth **`3,286 -> 22,341 RPS`** (**+580%**, `70 µs` overhead); `<2 ms` revocation | **None** (opt-in wrapper) | Pure TS (`none`) |
| **`0.0.11` Quick Win** | **Pin bumps: `@hono/hono` `4.13.23`, `rou3` `1.0.0`** | `packages/service/deno.json` | **0.5 d** | **`+29%..+42%`** param routing; keeps Zod 4 & `@orpc/*@1.17.3` | **None** | Pure TS (`none`) |
| **`0.0.11` Quick Win** | **`wireRpc` plugin opt-out flags** (`cors`, `smartCoercion`) + `readJsonFast` (`req.raw.json()`) | `packages/service/src/primitives/handlers.ts`, `packages/service/src/builder/service-rpc.ts` | **0.5 d** | oRPC 200B POST **`+50.7%..+236%`** when opted out; `-28%` 10KB JSON CPU | **None** (defaults stay `true`) | Pure TS (`none`) |
| **`0.0.11` Quick Win** | **Partial `command_outbox_due` index + `unnest` outbox/audit inserts** (`#2736`) | `packages/database/src/commands/adapters/postgres-command-rows.ts`, `packages/database/tests/fixtures/command-store/migration.sql` | **1 d** | Prevents multi-hour relay scan collapse; `10×` bulk insert batching | **None** (additive SQL index advisory) | Pure TS (`none`) |
| **`0.0.11` Additive** | **`@netscript/database/pg-fast` (`postgres@4.2.0` w/ PgBouncer toggle) + singleflight cache coalescer** (`#2736`) | `packages/database/` (new `./pg-fast` export) + `@netscript/cache` helper | **2–3 d** | PK **`19,101 RPS`** (**+107%** vs `pg` raw, beats Rust SQLx); fixes 4-vCPU stampedes | **None** (`PrismaPg` untouched) | Pure TS (`none`) |
| **`0.0.11` Quick Win** | **CLI `compile` & prod Docker flags** (`--cached-only`, `minimumDependencyAge`, `--include` workers, cgroup heap / `ulimit -n` `#2735`) | `packages/cli/src/kernel/adapters/deploy/compile/{compile-runner.ts,compile-targets.ts}`, `v8-profiles.ts` | **2–3 d** | Idle RAM **`226 -> 80 MiB` (`-65%`)**, cold start **`2,130 -> 587–772 ms`**, no 24h npm boot traps | **None** | Pure TS (`none`) |
| **`0.0.11` Opt-In (`wireRpc`)** | **Keep `CORSPlugin` & `ZodSmartCoercionPlugin` default `true` permanently (`cors: false` / `smartCoercion: false` opt-out)** (Owner DX Policy; flip cancelled) | `packages/service/src/primitives/handlers.ts`, `service-rpc.ts` | **—** | Zero DX break; routes needing max speed opt out explicitly for **`+50%..+236%`** | **Zero break** (`true` permanent default) | Pure TS (`none`) |
| **`0.0.11` Opt-In** | **Real Web `Worker` Pool + `Deno.serve({ reusePort })` Cluster** (`#2738`, `#2766`) | `plugins/workers/worker/job-runner-pool.ts`, `packages/service/src/builder/service-listener.ts` | **3–4 d** | S5 **`313 -> 346 jobs/s`**, `5.25 ms` `/up` p99; multi-core HTTP scaling once singleflight lands | **Opt-in** (`--unstable-net` & worker `--include`; HTTP single-isolate remains default) | Pure TS (`none`) |
| **`0.0.11` Opt-In** | **Pure-TS `Deno.TcpConn` HTTP/1.1 SSE Hub** inside `plugins/streams` (`#2770`, HTTP/2 `ReadableStream` remains permanent default) | `plugins/streams/services/src/service.ts` / `bounded-file-store.ts` | **3–4 d** | S7 SSE RAM **`67.3 -> 20.1 MiB/1k` (`-70%`)** without native builds | **Opt-in flag** (`false` default; plain HTTP/1.1 internal port; H2/TLS falls back safely) | Pure TS (`none`) |
| **`0.0.11` Opt-In** | **StandardSchema `typebox@1.4.7` subpath adapter (`@netscript/contracts/typebox`)** for `100 KB+` routes (`#2771`) | `packages/contracts/` (`./typebox`) | **0.5 d** | 100 KB throughput **`1,078 -> 1,783 RPS` (`+65%`, beats Rust)** | **Opt-in subpath** (Zod 4 remains permanent default) | Pure TS (`none`) |
| **Skip / Dropped** | **Stage 2 Rust FFI SSE Hub (`rust-ffi-hub`)** *(dropped as overkill)*; heavy CPU FFI stays `RFC 0000` Tier 2 opt-in only | Optional `RFC 0000` Tier 2 CPU workers only | — | `-70%` pure-TS opt-in HTTP/1.1 SSE hub captures the practical memory win without `.so`/`.dylib` binary ops tax | Dropped Stage 2 SSE FFI | — |
| **Skip / Defer** | **Upgrade to `hono@5.0.0-rc.1` or `ioredis@6.1.1`** | — | — | **Regression:** `hono@5-rc` slower than `4.13.23`; `ioredis@6.1.1` **`-18.2%` GET** | Avoid instability & perf loss | — |
| **Skip / Defer** | **Rust FFI Postgres bridge (`rust-ffi-pg`)** | — | — | **-65.5% loss** (`6,588` vs `19,101 RPS` PK) due to `6.52 µs` `nonblocking` thread hops | Never bridge SQL over FFI | — |
| **Skip / Defer** | **Rust FFI/WASM JSON validation (`S10`) & WASM Webhook (`S6`)** | — | — | S10 Rust slower than pure TS at 10 KB/100 KB; S6 pure TS `node:crypto` already beats Rust (`14.8k` vs `13.4k`) | Unnecessary toolchain complexity | — |
