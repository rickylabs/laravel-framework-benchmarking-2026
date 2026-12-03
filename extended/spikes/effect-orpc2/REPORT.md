# Spike Lane 3 — Effect + oRPC v2 + OpenAPI (`effect-orpc2`) Report

> **Scope & Status:** Three production-grade Dockerized prototypes built with Deno `2.9.8`, `effect@4.2.0`, and `@orpc/*@2.0.0-beta.54` (Stage A, Stage B1, Stage B2 control), verified end-to-end with unit tests and locked `1 vCPU` (`--cpus=1.0 --cpuset-cpus=2`) DinD benchmarks on `DOCKER_HOST=tcp://framework-bench-dind:2375` across Wave 2 Tracks **S8**, **S2** and Wave 3 Tracks **S10 / S11**, plus in-process microbenchmarks and DX/type-system audits.

---

## 1. Executive Summary

Replacing Hono + oRPC v1 (`@netscript/service` v0.0.10) with **Effect `HttpRouter` + oRPC v2 (`@orpc/server@2.0.0-beta.54` + `@orpc/openapi@2.0.0-beta.54`) + zero-copy `HttpServerResponse.raw` passthrough** (**Stage A**) eliminates NetScript's auth/middleware cliff and transforms in-process BFF fanout:

- **S8 Protected RBAC throughput (`1 vCPU` DinD):** Jumps from **`3,286.07` RPS (`19.65%` retention, `3,590 us` overhead)** on NetScript v0.0.10 to **`7,809.24` RPS (`90.08%` retention, `510 us` overhead)** on Stage A (**`2.38x` faster**, **`7.0x` lower auth overhead**), beating NestJS (`6,373.91` RPS) and beating Encore on retention (`90.08%` vs `68.08%`).
- **S2 Uncached In-Process BFF (3 internal RBAC+traceparent hops/req):** Jumps from **`479.46` RPS (`29.45 ms` p50)** on NetScript v0.0.10 (`419.59` RPS HTTP) to **`4,502.88` RPS (`2.77 ms` p50)** on Stage A (**`9.39x` faster** than NetScript, `7.17x` Encore `627.89`, `8.87x` NestJS `507.56`).
- **Two Critical Discovery Findings:**
  1. **Effect `HttpServerResponse.fromWeb` double-stream penalty (`+81 us/req`):** Wrapping `@orpc/*/fetch` Web `Response` objects with `HttpServerResponse.fromWeb(res)` routes every JSON body through `Stream.fromReadableStream` -> Effect Fiber stream pump -> re-wrapped `ReadableStream`, capping Stage A public RPS at `3,618.14` (`9,027 req/s` in-process). Switching to `HttpServerResponse.raw(res, { status: res.status })` triggers Effect's zero-copy passthrough (`HttpServerResponse.js:623-629`), raising Stage A DinD public RPS **`2.40x`** to **`8,669.09` RPS** (`33,439 req/s` in-process) while preserving Effect `HttpMiddleware.tracer` status attributes and full OpenTelemetry export.
  2. **oRPC v2 Middleware Deduplication Removal:** In oRPC v2, calling `const authed = impl.use(mw)` and then passing `authed` into `authed.router({ ... })` executes `mw` **twice per request** (`implementer-router.js:31-36` + `91`). Procedures must be constructed from `authed.op.handler(...)` and assembled with `impl.router({ ... })` (on the un-middleware'd implementer).

**Architectural Verdict:** Adopt **Stage A (Effect HTTP boundary + oRPC v2 + Zod + native oRPC procedure middleware)** as NetScript's primary replacement for Hono + oRPC v1 (`#2671`, `#2672`, `#2738`), keep **Stage B1 (`@orpc/effect`)** as an optional domain-layer adapter rather than the default contract/hot-path engine (`~1.4–2.0x` slower than Stage A on validated HTTP & nested JSON), and reserve **Stage B2 (Pure Effect `HttpApi`)** as a performance benchmark target (`15,935–22,144` public RPS) demonstrating that NetScript should eventually replace the Web `Request`/`Response` bridge inside `@orpc/*/fetch` with direct Effect/standard response conversion to close the remaining `8.7k` vs `15.9k` public-route gap.

---

## 2. Prototypes & Test Coverage

All code lives inside `/home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/effect-orpc2/`:

| Variant | HTTP Runtime | RPC / Contract / Schema | DI & Auth Pipeline | OpenAPI & Docs |
| :--- | :--- | :--- | :--- | :--- |
| **Stage A** (`stage-a/`) | Effect `HttpRouter.toWebHandler` -> `Deno.serve` (zero-copy `HttpServerResponse.raw`) | `@orpc/server@2.0.0-beta.54` + `@orpc/openapi` + `@orpc/zod` (`zod@4.6.7`) | Native oRPC procedure middleware (`auth` -> `RBAC` -> `GCRA` pre-validation) + `ProtocolGuardHandlerPlugin` | OpenAPI **`3.2.0`** + `bearerAuth` + `x-netscript-roles` + Scalar UI |
| **Stage B1** (`stage-b1/`) | Effect `HttpRouter.toWebHandler` -> `Deno.serve` + `effect/context` injection | `@orpc/effect@2.0.0-beta.54` + `Effect.Schema` + `EffectSchemaToJsonSchemaConverter` | `middlewareGen` + `AuthService` / `RateLimitService` `Layer` DI + `bridgeDomainErrorToORPC` (`effect/wrap`) | OpenAPI **`3.2.0`** + `bearerAuth` + `x-netscript-roles` + Scalar UI |
| **Stage B2** (`stage-b2/`) | Pure Effect `HttpApiBuilder` + `HttpRouter.toWebHandler` (`0` `@orpc/*` imports) | Effect `HttpApi` + `HttpApiEndpoint` + `Effect.Schema` | `HttpApiMiddleware.Service` (`HttpApiSecurity.bearer`) + `AuthService` / `RateLimitService` `Layer` DI | OpenAPI **`3.1.0`** (`OpenApi.fromApi`) + `HttpApiScalar.layerCdn` (`bearer` scheme, no `x-netscript-roles`) |

Verification before DinD benchmarks (`deno test --unstable-kv --allow-all bench/unit_test.ts`):
- **4 / 4 unit test suites passed (`150 ms`):** full S8 RBAC & auth-before-validation (`401` before `400`), live SSE revocation closing streams (`DONE`), `X-NetScript-RPC-Protocol` `426 CLIENT_UPGRADE_REQUIRED` + `Vary` + `CORS` + `OPTIONS` preflight + CSRF protection (`403`), S10 payload validation + checksum + error counter parity, S2 uncached/cached/invalidation + trace propagation, OpenAPI `3.2.0` (`bearerAuth` + `x-netscript-roles`) / `3.1.0` + Scalar `/api/docs`, and live OTLP `/v1/traces` JSON export with W3C `traceparent` prefix preservation (`778899aabbccddeeff001122`).

---

## 3. Benchmark Results (Before / After Comparison, `1 vCPU` Pinned DinD)

Source of truth: [`summary.json`](file:///home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2/summary.json), [`summary-fromweb-baseline.json`](file:///home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2/summary-fromweb-baseline.json), [`micro-dx.json`](file:///home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2/micro-dx.json), and Wave 2/3 baselines.

### 3.1 Track S8 — Auth, RBAC, SSE Revocation & Protocol Compliance (`16` conc, `3000 ms`, `1 vCPU`)

| Stack / Variant | Public RPS | Public p50 / p99 | Protected RBAC RPS | Protected p50 / p99 | Retention % | Auth Overhead | 401 RPS | 403 RPS | Revoke ms | Image MB | Peak RAM |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **NetScript v0.0.10** *(Hono + oRPC v1 baseline)* | `16,726.18` | `0.81 / 4.46 ms` | `3,286.07` | `4.40 / 11.75 ms` | `19.65%` | `3,590 us` | `5,812.71` | `2,305.45` | `1.87 ms` | `211.61` | `140.3 MiB` |
| **Stage A (pre-fix `fromWeb`)** *(double-stream)* | `3,618.14` | `3.07 / 20.10 ms` | `3,041.88` | `3.79 / 25.32 ms` | `84.07%` | `720 us` | `4,762.65` | `3,329.61` | `3.74 ms` | `267.16` | `147.5 MiB` |
| **Stage A (Effect + oRPC v2 + Zod, `raw`)** | **`8,669.09`** | `1.22 / 11.40 ms` | **`7,809.24`** | `1.73 / 7.16 ms` | **`90.08%`** | **`510 us`** | `10,809.14` | `6,733.86` | `2.81 ms` | `267.16` | `138.7 MiB` |
| **Stage B1 (`@orpc/effect` + `Schema`, `raw`)** | `6,763.21` | `1.69 / 11.67 ms` | `5,397.70` | `2.47 / 8.91 ms` | `79.81%` | `780 us` | `7,156.65` | `5,437.20` | `1.70 ms` | `261.01` | `138.1 MiB` |
| **Stage B2 (Pure Effect `HttpApi` Control)** | **`15,935.17`** | `0.87 / 4.46 ms` | `6,656.49` | `2.08 / 7.31 ms` | `41.77%` | `1,210 us` | `7,055.63` | `5,864.58` | `1.65 ms` | `258.31` | **`124.4 MiB`** |
| **Encore** *(Wave 2 baseline)* | `18,217.22` | `0.69 / 5.02 ms` | `12,401.63` | `1.05 / 4.73 ms` | `68.08%` | `360 us` | `11,804.89` | `11,323.19` | `1.32 ms` | `271.22` | `106.8 MiB` |
| **NestJS** *(Wave 2 baseline)* | `5,259.60` | `2.25 / 13.30 ms` | `6,373.91` | `1.93 / 9.06 ms` | `121.19%` | `0 us` | `6,452.55` | `5,604.95` | `0.62 ms` | `237.76` | `107.3 MiB` |
| **Laravel + Rust** *(Wave 2 baseline)* | `24,900.49` | `0.55 / 2.31 ms` | `24,436.99` | `0.61 / 1.92 ms` | `98.14%` | `60 us` | `22,383.23` | `21,686.18` | `0.42 ms` | `103.42` | `6.52 MiB` |

**Key Observations on S8:**
1. **Why NetScript v0.0.10 looked fast on Public (`16,726`) and collapsed on Protected (`3,286`):** In `wave2/netscript/services/s8-auth/src/main.ts`, `/public/ping` is a raw Hono `.route('get', '/public/ping', ...)` fast path with an `allowAnonymous` bypass, whereas `/protected/chirps` runs Hono `createHonoTracingMiddleware` + `AsyncLocalStorage.run(...)` + `createAuthnMiddleware` (`new Headers(c.req.raw.headers)`, async logger allocations) + `createAuthzMiddleware` (`rou3` lookup inside `ContractAuthorizer`). All three spike prototypes route **100% of endpoints through their real typed router** (`OpenAPIHandler` or `HttpApiBuilder`) with no raw `.route()` bypass.
2. **Stage A leads ALL JS/TS stacks on Protected RBAC (`7,809.24` RPS) except Go/Rust-native Encore (`12,401.63`):** Stage A cuts per-request auth overhead by **`85.8%`** (`3,590 us` -> `510 us`), runs **`2.38x`** faster than NetScript v0.0.10 and **`1.23x`** faster than NestJS, and achieves **`90.08%`** throughput retention.
3. **Stage A beats Stage B2 on Protected RBAC (`7,809` vs `6,656` RPS)** despite trailing on Public (`8,669` vs `15,935` RPS): Stage A's async oRPC middleware runs directly on the JS Promise path (`Map.get` static token fast path + `GcraRateLimiter`) with zero Effect fiber scheduling overhead for authn/authz, whereas Stage B2's `HttpApiMiddleware` executes Effect fibers + `Context` lookups + `Schema` response encoding per protected request.
4. **Live Protocol Parity:** Both Stage A and Stage B1 passed live DinD checks for `X-NetScript-RPC-Protocol` (`426 CLIENT_UPGRADE_REQUIRED` on missing header or `orpc-v1`, `Vary: X-NetScript-RPC-Protocol`, `200` on `orpc-v2`, `204` `OPTIONS` CORS preflight, typed `401`/`403` errors).

---

### 3.2 Track S10 / S11 — Nested Payload Validation & OpenTelemetry OTLP Tax (`16` conc, `3000 ms`, `1 vCPU`)

> **Fairness Note on S10 / S11:** In Wave 3 (`wave3/netscript/services/s10-validation/src/main.ts`), NetScript v0.0.10 bypassed oRPC via raw Hono `.route('post', '/echo/validate', ...)` and validated **input only** (`EchoValidateInputSchema.safeParse`), returning unvalidated output JSON (`1` span/request via `@opentelemetry/sdk-trace-node`). In contrast, **Stage A, Stage B1, and Stage B2 validate BOTH input AND output schemas** (double-traversing all `625` nested items on `100 KB`) inside the full typed router (`OpenAPIHandler` / `HttpApiBuilder`). Furthermore, **Stage A** exported `1` HTTP server span/request via Effect's native `OtlpTracer`, while **Stage B1** and **Stage B2** exported **2 spans/request** (HTTP server span + child `orpc.echo.validate` / `effect.httpapi.echo.validate` span).

| Stack / Variant | 200B OFF | 10KB OFF | 100KB OFF (`MB/s`) | 200B ON (`Delta`) | 10KB ON | 100KB ON | Spans Exported (`Prefix Matched`) | Mem OFF -> ON |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **NetScript v0.0.10** *(raw Hono, input-only Zod, Node OTEL)* | `16,925.78` | `7,354.79` | `1,077.85` (`114.23`) | `13,171.36` (`-22.18%`) | `5,888.08` | `1,119.12` | `60,582` (`60,581`) | `152.0 -> 171.6 MiB` (`+19.6`) |
| **Stage A** *(oRPC v2 I/O Zod + Effect OTLP)* | **`7,440.25`** | **`3,669.85`** | **`558.53`** (`59.19`) | **`5,009.11`** (`-32.68%`) | **`2,475.08`** | **`480.26`** | `23,963` (`23,960`) | `212.2 -> 205.8 MiB` (`-6.4`) |
| **Stage B1** *(@orpc/effect I/O `Effect.Schema` + 2 spans)* | `5,525.68` | `1,885.38` | `275.23` (`29.17`) | `2,982.91` (`-46.02%`) | `1,428.41` | `251.85` | `28,061` (`28,058`) | `242.7 -> 219.0 MiB` (`-23.7`) |
| **Stage B2** *(Pure `Effect.HttpApi` I/O `Schema` + 2 spans)* | `7,067.69` | `3,246.68` | `499.45` (`52.93`) | `4,794.11` (`-32.17%`) | `2,313.32` | `477.05` | `45,611` (`45,608`) | **`146.9 -> 158.7 MiB`** (`+11.8`) |
| **Encore** *(Wave 3 baseline)* | `10,322.64` | `843.13` | `91.41` (`9.69`) | `6,575.61` (`-36.30%`) | `669.17` | `68.65` | `21,965` (`21,964`) | `1096.7 -> 982.8 MiB` |
| **NestJS** *(Wave 3 baseline)* | `3,789.39` | `2,623.43` | `775.52` (`82.19`) | `2,732.36` (`-27.89%`) | `2,260.02` | `722.59` | `17,187` (`17,186`) | `151.9 -> 157.8 MiB` |
| **Laravel + Rust** *(Wave 3 baseline)* | `18,479.60` | `8,349.21` | `1,622.93` (`172.00`) | `16,989.74` (`-8.06%`) | `8,044.35` | `1,507.24` | `159,340` (`159,336`) | `11.97 -> 15.32 MiB` |

**Key Observations on S10 / S11:**
1. **Zod v4 inside Stage A oRPC v2 outperforms BOTH Effect `Schema` stacks (Stage B1 and Stage B2) at all 3 payload sizes** (`7,440` vs `7,068` vs `5,526` RPS at `200B`; `3,670` vs `3,247` vs `1,885` RPS at `10KB`; `559` vs `499` vs `275` RPS at `100KB`). Zod v4 (`zod@4.6.7`) beats Encore `4.3x` at `10KB` and `6.1x` at `100KB`, and beats NestJS `1.96x` at `200B` and `1.40x` at `10KB`.
2. **Stage B1 `Effect.Schema` via `@orpc/effect` lags Stage A by `2x` on 10KB/100KB (`1,885` vs `3,670`, `275` vs `559`)** because `@orpc/effect` converts Effect `Schema` via Standard Schema + executes 3 Promise-Effect roundtrips per request, whereas Stage A stays on synchronous Zod v4 inside V8.
3. **Pure Effect `OtlpTracer.layer` works without Node `AsyncLocalStorage`:** All three stages achieved `otlpVerified: true` against `otel/opentelemetry-collector-contrib:latest` (`>99.98%` exact W3C `traceparent` prefix match), proving Effect 4's native `HttpMiddleware.tracer` + `OtlpTracer` replaces `@opentelemetry/sdk-trace-node` in Deno cleanly (and takes the zero-frame `nativeTracer` fast path when `OTEL_ENABLED=0`). Note that `Stage A`'s per-request HTTP span OTLP tax (`-32.68%` at `200B`) reflects `OtlpSerialization.layerJson` serialization overhead vs `@opentelemetry/sdk-trace-node` (`-22.18%`), though `OtlpTracer` avoids the `+19.6 MiB` Node OTEL SDK heap tax. Also notice Stage B2's tighter memory footprint (`146.9 MiB` vs Stage A `212.2 MiB` at 100KB bursts).

---

### 3.3 Track S2 — In-Process Procedure Pipeline (`1 vCPU` DinD + Microbenchmark)

#### DinD BFF Load (`16` conc, `4000 ms` uncached / `2500 ms` cached, 3 authenticated RBAC internal hops per uncached request)

| Stack / Variant | Uncached BFF RPS | Uncached p50 / p99 | Cached BFF RPS *(KV `:memory:`)* | Cached p50 / p99 | Peak RAM | Image MB |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **NetScript v0.0.10 (`in_process`)** | `479.46` | `29.45 / 88.93 ms` | **`4,565.72`** | `3.24 / 8.37 ms` | `167.5 MiB` | `212.03` |
| **NetScript v0.0.10 (`http`)** | `419.59` | `34.09 / 96.89 ms` | `4,455.24` | `3.29 / 9.12 ms` | `146.9 MiB` | `212.03` |
| **Stage A (`oRPC v2 createRouterClient`)** | **`4,502.88`** | **`2.77 / 15.03 ms`** | `3,939.90` | `3.75 / 10.46 ms` | `145.3 MiB` | `267.16` |
| **Stage B1 (`@orpc/effect createEffectClient`)** | `2,402.92` | `5.31 / 24.44 ms` | `2,583.41` | `5.39 / 16.70 ms` | `140.5 MiB` | `261.01` |
| **Stage B2 (Pure Effect Service Control)** | `4,208.47` | `2.83 / 15.35 ms` | `4,522.78` | `3.11 / 13.13 ms` | `133.5 MiB` | `258.31` |
| **Encore** *(Wave 2 baseline)* | `627.89` | `22.51 / 66.02 ms` | `5,014.37` | `3.01 / 7.21 ms` | `127.2 MiB` | `271.22` |
| **NestJS** *(Wave 2 baseline)* | `507.56` | `26.53 / 71.82 ms` | `4,479.56` | `2.97 / 10.65 ms` | `144.3 MiB` | `237.76` |
| **Laravel + Rust** *(Wave 2 baseline)* | `19,086.22` | `0.77 / 2.39 ms` | `18,724.71` | `0.80 / 2.26 ms` | `7.04 MiB` | `103.42` |

#### Direct In-Process Call Microbenchmark (Zero HTTP Hop, Auth + RBAC + Traceparent + Zod/Schema Active)

From [`micro-dx.json`](file:///home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2/micro-dx.json) (`5,000` single-hop / `2,500` 3-hop iterations):

| Benchmark Case | Ops / Sec | Mean (`us`) | p50 (`us`) | p99 (`us`) |
| :--- | ---: | ---: | ---: | ---: |
| **Stage A: direct `call(router.feed)`** *(oRPC v2 + Zod)* | `114,574.32` | `8.56 us` | `8.32 us` | `18.29 us` |
| **Stage A: `createRouterClient.feed`** *(oRPC v2 + Zod)* | **`130,779.31`** | **`7.43 us`** | **`6.53 us`** | **`14.33 us`** |
| **Stage A: 3-hop `Promise.all` fanout** | **`58,407.77`** | **`16.93 us`** | **`16.85 us`** | **`36.99 us`** |
| **Stage B2: Pure Effect Auth + Schema (`feed`)** | `90,400.55` | `10.98 us` | `9.56 us` | `21.15 us` |
| **Stage B2: Pure Effect 3-hop `Effect.all`** | `39,592.83` | `25.16 us` | `20.19 us` | `70.83 us` |
| **Stage B1: `@orpc/effect createRouterClient.feed`** | `37,089.07` | `26.83 us` | `20.34 us` | `76.78 us` |
| **Stage B1: `@orpc/effect createEffectClient.feed`** | `35,737.19` | `27.86 us` | `21.69 us` | `84.10 us` |
| **Stage B1: `@orpc/effect` 3-hop `Effect.all` fanout** | `17,274.68` | `57.76 us` | `48.43 us` | `144.01 us` |

**Why S2 exploded by `9.39x`:** NetScript v0.0.10's `in_process` client ran `app.request(...)` through **Hono's internal Fetch dispatch + Hono tracing + auth middleware per hop** (`479.46` RPS, barely faster than TCP localhost `419.59` RPS!). Stage A (`oRPC v2 createRouterClient`) skips Hono and HTTP completely, executing all 3 authenticated RBAC hops in **`16.93 us`** (`4,502.88` full HTTP BFF RPS end-to-end!).

---

## 4. Stage A vs Stage B1 vs Stage B2 — Engineering Analysis

### Why Stage A Wins as Default Service Runtime
1. **Fastest validated I/O & in-process fanout:** Beats Stage B1 across every single benchmark (`+28%` public, `+45%` protected, `+94%` 10KB, `+103%` 100KB, `+87%` S2 uncached BFF, `3.4x` faster 3-hop microbenchmark).
2. **Zero `@orpc/effect` boundary tax:** `@orpc/effect` inserts `Effect.runPromiseWith` / `Effect.tryPromise` bridges at `middlewareGen`, `.effect()` handlers, and `createEffectClient`, adding **`+20 us` per procedure call** (`27.86 us` vs `7.43 us`) — unacceptable for tight BFF fanouts.
3. **Cleanest OpenAPI 3.2 output without double schema conversion:** Stage A produces native OpenAPI `3.2.0` via `@orpc/zod`'s `ZodToJsonSchemaConverter` (`4` protected ops with `bearerAuth` + `x-netscript-roles` verified).
4. **Effect `HttpRouter` + `OtlpTracer` works *around* oRPC v2 without forcing users to write `Effect.gen` in every handler:** Stage A still gains Effect v4's `Layer` lifecycle, `OtlpTracer` (`W3C traceparent` -> OTLP JSON), and `HttpRouter` composability at the transport shell.

### Why Stage B1 (`@orpc/effect`) Still Matters (and Where It Hurts)
- **What actually works nicely:** `Effect.Service` / `Layer` DI and Effect child spans (`Effect.withSpan('orpc.echo.validate')`) cleanly cross oRPC's boundary via `'effect/context'`, and `Effect.Effect` errors cleanly bridge to `ORPCError` via `'effect/wrap'`.
- **Real friction discovered:**
  1. TypeScript requires explicit `'effect/context'` return alignment across branches inside `middlewareGen` when narrowing `Context<Services>`, which breaks natural early-return inference.
  2. `@orpc/effect` runs `Effect.tryPromise` inside `createEffectClient` and `Effect.runPromise` inside `.effect()`, costing `~3.7x` in-process throughput vs plain oRPC v2 (`35.7k` vs `130.8k` ops/sec).
  3. `@orpc/effect@2.0.0-beta.54` relies on Deno side-effect augmentation imports (`import '@orpc/effect/extensions/effect'; import '@orpc/effect/extensions/schema';`) — easy for AI agents or humans to forget or break under tree-shaking unless encapsulated in a single NetScript prelude module.

### What Stage B2 (`Pure Effect HttpApi`) Teaches Us
- **Pure Effect `HttpApi` is extraordinarily fast on lightweight JSON (`15,935–22,144` public RPS, `124.4–146.9 MiB` peak RAM, `258.31 MB` image, zero `@orpc/*` deps).**
- **However, replacing oRPC entirely with `HttpApi` breaks critical NetScript requirements:**
  1. **No oRPC RPC protocol (`POST /api/rpc/*`):** Loses `RPCHandler`, `X-NetScript-RPC-Protocol: orpc-v2` negotiation, CSRF GET guard, batching, and typed `RPCLink` / `createRouterClient` direct invocation.
  2. **OpenAPI `3.1.0` instead of `3.2.0`, and no `x-netscript-roles`:** `OpenApi.fromApi` emits OpenAPI `3.1.0` with generic `bearer` scheme (`securitySchemes: ["bearer"]`, `x-netscript-roles: null`), whereas oRPC v2 emits `3.2.0` (`bearerAuth` + custom extensions).
  3. **Slower protected throughput than Stage A (`6,656` vs `7,809` RPS)** because `HttpApiMiddleware` forces Effect Fiber + Schema encoding overhead on every authenticated request.

---

## 5. Quality & Developer Experience (DX) Audit

### 5.1 Typecheck Speed (`10`-Trial `deno check --no-lock` on Deno `2.9.8`)
Observed in [`micro-dx.json`](file:///home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2/micro-dx.json) (`1` warmup + `10` measured runs):

| Target | Mean | Median | p95 | Min / Max | Status |
| :--- | ---: | ---: | ---: | ---: | :--- |
| **Stage A** (`stage-a/main.ts`) | `40.85 ms` | `41.56 ms` | `46.09 ms` | `36.72 / 46.09 ms` | Passed (0 errors) |
| **Stage B1** (`stage-b1/main.ts`) | `35.66 ms` | `35.63 ms` | `38.35 ms` | `32.90 / 38.35 ms` | Passed (0 errors) |
| **Stage B2** (`stage-b2/main.ts`) | `32.60 ms` | `32.81 ms` | `35.46 ms` | `30.54 / 35.46 ms` | Passed (0 errors) |

Zero TS instantiation blowup with `effect@4.2.0` + `@orpc/*@2.0.0-beta.54` + `zod@4.6.7`.

### 5.2 `isolatedDeclarations: true` JSR Audit
Testing `isolatedDeclarations: true` across the codebase exposed real JSR publishing blockers that must be wrapped before landing `@netscript/contracts` / `@netscript/service`:
- **`shared` (`156` errors):** `TS2883` non-portable inferred types (`ContractBuilderWithInputOutput`, `ContractBuilderWithOutput`, `AnyMetaPlugin`, `Meta`) on exported `oc...` contract chains and `defineMeta(...)`, plus `TS9010`/`TS9011` on unannotated `Schema.Struct(...)` / default-parameter exports (`auth-core.ts:347`).
- **`stage-a` (`96` errors)**, **`stage-b1` (`138` errors)**, **`stage-b2` (`86` errors):** `Schema.Struct(...)` exports in `schemas-effect.ts` (`TS9010`), `oc` chains in `contracts-effect.ts` (`TS2883`/`TS9013`), and `HttpApi.make(...)` definitions.
- **Implication:** Explicit type annotations (or a typed `defineContract()` / `ProcedureContract` wrapper helper in `@netscript/contracts` avoiding re-exporting unannotated `oc` builder chains) are mandatory for `isolatedDeclarations: true` JSR compliance.

### 5.3 Deno `2.9.8` Compatibility, Bundle Size & OpenAPI Completeness
- **`minimumDependencyAge`:** Deno `2.9.8` defaults to a 24h dependency age quarantine (`P1D`), which blocks freshly published `effect@4.2.0` / `@effect/opentelemetry@4.2.0` unless `"minimumDependencyAge": { "age": "PT0S" }` is set or `--minimum-dependency-age=0` is used.
- **Image Size (`denoland/deno:2.9.8` `deno compile` -> `debian:bookworm-slim`):**
  - `NetScript v0.0.10`: `211.61 MB` (S8) / `226.35 MB` (S10)
  - `Stage A`: `267.16 MB` (`+55.55 MB` vs v0.0.10 S8 due to `effect` + `@orpc/*` v2; note Effect pulls `effect` full package tree)
  - `Stage B1`: `261.01 MB` (drops `zod`)
  - `Stage B2`: `258.31 MB` (zero `@orpc/*` packages — confirms Deno runtime binary dominates `~200+ MB` baseline and `effect` adds `~47 MB` compiled code/assets)
- **OpenAPI Spec Audit:**
  - Stage A & Stage B1 emit **`openapi: "3.2.0"`** (`9` paths, `9` ops, `4` protected ops with `bearerAuth` security & `x-netscript-roles`, Scalar CDN docs at `/api/docs`), though `components.schemas` count is `0` unless `.components` schemas are explicitly named/registered (oRPC v2 inlines path schemas by default).
  - Stage B2 emits **`openapi: "3.1.0"`** (`9` paths, `9` ops, `3` `components.schemas`, `securitySchemes: ["bearer"]`, missing `x-netscript-roles`).

### 5.4 Learning Curve & AI-Authoring Assessment (Honest Verdict)
- **Stage A (High AI & Human ergonomics):** Standard async functions, familiar Zod v4 schemas, zero generator boilerplate inside routes. The **only sharp edge** is oRPC v2's removal of middleware deduplication (`impl.router` vs `authed.router`) — easily enforced by a single `@netscript/service` `createRouter()` wrapper or lint check.
- **Stage B1 (`@orpc/effect` — Medium-High friction):** Requires knowing `import '@orpc/effect/extensions/{effect,schema}'`, managing `WithEffectContext<Services>`, manually narrowing `Context.Context<...>` inside `middlewareGen`, and distinguishing `createRouterClient` (`Promise`) vs `createEffectClient` (`Effect`). AI models also easily confuse Effect v3 vs Effect v4 (`4.2.0` moved `@effect/platform` into `effect/http` and `@effect/opentelemetry` into `effect/observability`, replaced `ManagedRuntime` patterns with `Layer.build` / `HttpRouter.toWebHandler`, and changed `Schema.TaggedError` syntax).
- **Stage B2 (Effect-native only):** Best for greenfield Effect-only libraries, but loses oRPC's contract-first RPC + multi-protocol story (`RPCHandler`, OpenAPI `3.2.0`, `x-netscript-roles`).

---

## 6. Explicit Recommendations for `#2671`, `#2672`, and `#2738`

### 1. `#2671` (RFC 0012 — oRPC Router/Client Pipeline)
- **Complete Stage 2 cleanly using Stage A's architecture (NO Hono middleware, NO `@orpc/effect` requirement in default path):**
  - Move authn, RBAC (`accessMeta`), and rate limiting (`rateLimitMeta`) inside native oRPC procedure middleware **before** schema input validation (`authed.op.handler(...)` passed to base `impl.router(...)`). This cuts auth overhead from `3,590 us` -> `510 us` and raises S8 retention from `19.65%` -> `90.08%`.
  - Use `createRouterClient(router, { context })` directly for all `in_process` service-to-service / BFF calls instead of `app.request(...)` Hono loops (**`9.39x` throughput gain**, `479.46` -> `4,502.88` RPS).
- **Guard against v2 double-middleware footgun:** Wrap router creation in `@netscript/service` so callers never accidentally call `authed.router(...)` directly with already-middleware'd procedures.

### 2. `#2672` (RFC 0013 — oRPC v2 Readiness)
- **Proceed with `@orpc/*@2.0.0-beta.54` -> stable v2 upgrade, preserving RFC 0013 §4.2–4.3 contracts:**
  - `ProtocolGuardHandlerPlugin({ before: ['~cors'] })` (`426 CLIENT_UPGRADE_REQUIRED`, `Vary: X-NetScript-RPC-Protocol`, `OPTIONS` preflight exemption) and `allowMethods: isAllowedRpcMethod` integrate cleanly on `RPCHandler`.
  - Keep **Zod v4** as NetScript's default contract schema (`2x` faster than Effect `Schema` on 10KB/100KB nested JSON and simpler `isolatedDeclarations` surface), while supporting `Effect.Schema` opt-in via `@orpc/effect/extensions/schema` only where needed.
  - Project `accessMeta` into OpenAPI `3.2.0` (`bearerAuth` + `x-netscript-roles`) via `@orpc/server`'s **`walkProcedureContractsSync`** (note: `traverseContractProcedures` from v1 does not exist in `@orpc/server` v2!).
  - Require explicit type annotations / contract wrapper exports so `@netscript/contracts` satisfies Deno `isolatedDeclarations: true` without hitting `TS2883` (`ContractBuilderWithOutput` non-portable types).

### 3. `#2738` (V8 Hot-Path Trim & HTTP Transport Performance)
- **Remove Hono and `@netscript/service` HTTP-wrapper overhead (`wireRpc` / `fromWeb`):**
  1. Replacing Hono + `AsyncLocalStorage` + Hono auth middleware with Effect `HttpRouter` + oRPC v2 + `HttpServerResponse.raw(response, { status: response.status })` immediately unlocks **`7,809` protected RPS (`2.38x`)** and **`4,503` uncached BFF RPS (`9.39x`)**.
  2. **CRITICAL:** Never use `HttpServerResponse.fromWeb(res)` when bridging oRPC Fetch handlers into Effect `HttpRouter` (`-81 us/req`, `2.40x` HTTP throughput loss); always use zero-copy `HttpServerResponse.raw(res, { status: res.status })` **or** bridge `@orpc/openapi/standard` (`StandardOpenAPIHandler`) directly into `HttpServerResponse.text` / `jsonUnsafe` to bypass the extra `Web Request`/`Web Response` conversion altogether and close the gap toward Stage B2's `15.9k` RPS public baseline.
  3. **S10 validation reminder:** Re-architect Wave 3/product benchmarks to avoid testing raw `.route()` bypasses against full-pipeline numbers, and evaluate whether nested response output validation can be optionally bypassed/sampled in production hot paths where handlers return already-typed structs (`~2x` savings on 100KB arrays).
