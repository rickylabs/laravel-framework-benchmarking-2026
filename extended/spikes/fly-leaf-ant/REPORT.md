# Spike Lane 7 — `@ltgc/fly-leaf` + Multi-Runtime + Ant Runtime (`fly-leaf-ant`)

**Pre-RFC Technical & Benchmark Evaluation**  
**Date:** 2026-12-03  
**Hardware Constraints:** 1-vCPU pinned DinD (`--cpus=1.0 --cpuset-cpus=2`, `4g` RAM)

---

## Executive Verdict

- **Do NOT adopt `jsr:@ltgc/fly-leaf@0.0.5` (`SKIP`).** Both preloader entrypoints (`loader.mjs` and `loadAsync.mjs`) **crash at startup (`EXIT=1`) on Node 24.20, Bun 1.4.5, and Ant 17.0.2f2c03cb.0** with `TypeError: Cannot read properties of undefined (reading 'setTimeout')` due to an un-awaited async module initializer race (`await import("node:timers")`). Even when imported directly (`leaf.full.mjs` / `rt.*.mjs`), it omits NetScript's highest-friction APIs (`Deno.errors.*`, `Deno.watchFs`, `Deno.serve`, `Deno.openKv`, `Deno.cron`), breaks `Deno.Command` stdout on Ant (`"[object Readable]"`), crashes `Deno.addSignalListener` on Node/Ant, strips `globalThis.process`/`Buffer` on Deno (`-17%` to `-44%` throughput tax when preloaded), and introduces **`LGPL-3.0-or-later` / `LGPL-3.0-only` copyleft risk** into an **`Apache-2.0`** framework.
- **Build a NetScript-owned `Apache-2.0` `@netscript/runtime` shim (~600 LOC) + `srvx`** for **Tier-1 Multi-Runtime (`Deno 2.9.8` + `Node 24.20` + `Bun 1.4.5`)** (`~6–9 person-weeks` across runtime, KV/Queue, and CLI/Fresh tooling).
- **Adopt `Ant` (`themackabu/ant` `v17.0.2f2c03cb.0`) as a Tier-2 Edge Worker / Webhook / SSE Gateway target ONLY.** In a **`14.81 MB`** scratch container, native Ant boots in **`141.6 ms` p50** (`2.31 MiB` idle RAM) and delivers **`23,090` ping RPS**, **`19,389` WebCrypto HS256 auth RPS (`83.97%` retention — beating Deno native `15,093`)**, **`10,511–11,541` HMAC webhook RPS**, and **`21,122–24,305` SSE events/s** — *but* **cannot be Tier-1** because Ant's `AsyncLocalStorage` (`node:async_hooks`) loses context across `await Promise.resolve()` and timers, breaking NetScript's request-context logger, auth stream token propagation, and OpenTelemetry tracing.

---

## 1. Versions & Runtime Conformance Matrix

| Component | Tested Version | Notes |
| --- | --- | --- |
| **Deno** | `2.9.8` (`denoland/deno:2.9.8`) | V8 `15.0.245.2-rusty`, TypeScript `6.0.3` |
| **Node.js** | `24.20.0` (`node:24-slim`) | V8, built-in type-stripping (no `enum`) |
| **Bun** | `1.4.5` (`oven/bun:latest`) | JavaScriptCore |
| **Ant (Docker Hub)** | `17.0.556ee66a.0` (`themackabu/ant:latest`, 2026-11-09) | `14.9 MB` scratch image, static musl binary (`14.36 MB`) |
| **Ant (GitHub Latest)** | `v17.0.2f2c03cb.0` (2026-11-28) | Ant Silver / V8 `14.6.202.34-node.40`, `ant-linux-x64-musl.zip` (`14.6 MB` bin -> `14.81 MB` image) |
| **`@ltgc/fly-leaf`** | `0.0.5` (2026-12-01) | License: `LGPL-3.0-or-later`; deps `@ltgc/rochelle@0.3.5` (`LGPL-3.0-only`), `@ltgc/seamstress@0.1.2` (`LGPL-3.0-only`) |
| **Packages Tested** | `zod@4.6.7`, `hono@4.12.x`, `@orpc/server@1.16.x`, `srvx@0.8.x`, `pg@8.23.x`, `ioredis@5.11.x`, `@opentelemetry/api@1.9.x` | Installed cleanly via `npm` into `probe/node_modules` |

### 1.1 `@ltgc/fly-leaf@0.0.5` Live Conformance (`probe/probe-conformance.mjs` & `probe-deep.mjs`)

| Feature / API | Deno 2.9.8 | Node 24.20.0 | Bun 1.4.5 | Ant 17.0.2f2c03cb.0 |
| --- | --- | --- | --- | --- |
| **`loader.mjs` / `loadAsync.mjs` preload** | PASS (deletes `globalThis.process` & `Buffer`, proxies `Function`/`eval`) | **CRASH (`EXIT=1`)** (`lr.setTimeout` undefined) | **CRASH (`EXIT=1`)** (`lr.setTimeout` undefined) | **CRASH (`EXIT=1`)** (`lr.setTimeout` undefined) |
| **`leaf.full.mjs` / `rt.*.mjs` direct import** | PASS (`backend=Deno`) | PASS (`backend=Node`) | PASS (`backend=Bun`) | PASS (`backend=Ant`, `engine=Ant Silver`) |
| `env.get` / `set` / `toObject` | PASS | PASS | PASS | PASS |
| `fs` async & sync (`readTextFile`, `stat`, `mkdir`, `readDir`, `remove`) | PASS | PASS | PASS | PASS |
| `permissions.query` (no-op `'granted'` shim) | PASS | PASS | PASS | PASS |
| **`Deno.errors.*` (`NotFound`, etc.)** | PASS (`rt.deno.mjs`) / **ABSENT** in `leaf.full` named | **ABSENT (`undefined`)** | **ABSENT (`undefined`)** | **ABSENT (`undefined`)** |
| **`Deno.watchFs`** | PASS (`rt.deno.mjs`) / **ABSENT** in `leaf.full` | **ABSENT (`undefined`)** | **ABSENT (`undefined`)** | **ABSENT (`undefined`)** |
| **`Deno.Command` (`output()`)** | PASS (`"hi"`) | PASS (`"hi"`, default export) | PASS (`"hi"`, default export) | **BROKEN** (`stdout` decodes to `"[object Readable]"`) |
| **`Deno.addSignalListener`** | PASS | **FAIL** (`TypeError: T.on is not a function`) | PASS | **FAIL** (`TypeError: undefined is not a function`) |
| `Deno.serve`, `Deno.openKv`, `Deno.cron`, `Deno.listen`, `Deno.connect`, `Deno.dlopen` | **ABSENT** (`undefined`) | **ABSENT** (`undefined`) | **ABSENT** (`undefined`) | **ABSENT** (`undefined`) |

### 1.2 Runtime Platform & NetScript Ecosystem Conformance

| Capability / Library | Deno 2.9.8 | Node 24.20.0 | Bun 1.4.5 | Ant 17.0.2f2c03cb.0 |
| --- | --- | --- | --- | --- |
| `fetch` / `Request` / `Response` / `Headers` | PASS | PASS | PASS | PASS |
| `crypto.subtle` HMAC-SHA256 & HS256 JWT | PASS | PASS | PASS | PASS |
| `ReadableStream` SSE server + loopback | PASS (`Deno.serve`) | PASS (`srvx` / `node:http`) | PASS (`Bun.serve`) | PASS (`Ant.serve`) |
| `Temporal` | PASS | **FAIL (`undefined`)** | PASS | PASS |
| `WebSocket` / `EventSource` globals | Both `function` | `WebSocket` only (`EventSource` `undefined`) | `WebSocket` only (`EventSource` `undefined`) | Both `function` |
| Web `Worker` roundtrip | PASS | **FAIL (`Worker` global `undefined`; use `node:worker_threads`)** | PASS | PASS |
| **`AsyncLocalStorage` (`node:async_hooks`) across `await`** | PASS | PASS | PASS | **FAIL (`undefined` after `Promise.resolve()` and `setTimeout`)** |
| TypeScript execution (`.ts` incl. `enum`) | PASS | **FAIL** (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` on `enum`) | PASS | PASS (`{"ok":true,"out":"7:ant:reader"}`) |
| `npm:*` & `jsr:*` dynamic/ESM specifiers | PASS | **FAIL** (`ERR_UNSUPPORTED_ESM_URL_SCHEME`) | **FAIL** (package not found without lock/install) | **PASS** (auto-installs `npm:` & `jsr:` at runtime!) |
| `zod@4.6.7` / `hono` / `@orpc/server` / `srvx` | PASS | PASS | PASS | PASS |
| `node:net` TCP + `pg` startup + `ioredis` wire `PING` | PASS (`pg` startup ok; `ioredis` mock timeout) | PASS | PASS (`pg` startup ok; `ioredis` mock timeout) | **PASS** (`pg` startup + `ioredis` `PING -> PONG`) |
| `@opentelemetry/api` & `sdk-trace-base` import | PASS | PASS | PASS | PASS (import works, **context drops** due to `AsyncLocalStorage`) |
| Standalone binary compile | `deno compile` | SEA (`--experimental-sea-config`) | `bun build --compile` | `ant compile` (`12.8 MiB` binary) |

---

## 2. Package-by-Package NetScript Breakage Audit & Effort Estimate

Programmatic scan of `/home/agent/projects/netscript/repo/packages/` (34 packages) and `plugins/` (6 plugins) excluding tests, fixtures, `*.generated.ts`, and `packages/cli/e2e`:
- **Core non-test files scanned:** `2,625` TypeScript files
- **Core `Deno.*` references:** **`1,402` raw** (`1,295` non-comment code references)
- **Reported separately:** `packages/cli/e2e` (`195` files, `722` refs), `*.generated.ts` (`31` files, `216` refs — notably `agent-tools.generated.ts`: `109`, `embedded.generated.ts`: `106`, `skills.generated.ts`: `1`), tests & fixtures (`10,786` refs).

### 2.1 Top `Deno.*` APIs in Core Code (`1,295` code refs)

| Symbol | Code Refs | Fly Leaf Status | Required Strategy |
| --- | --- | --- | --- |
| `Deno.env.{get,set,toObject}` | `294` | Works (`leaf.full`) | Trivial `@netscript/runtime` `env` wrapper over `process.env` / `Deno.env` |
| `Deno.readTextFile`, `writeTextFile`, `stat`, `mkdir`, `readDir`, `remove`, `open`, `lstat`, `copyFile`, `realPath`, `makeTempDir`, `*Sync` | `400+` | Works (`leaf.full`) | Direct `node:fs` / `node:fs/promises` + `node:os` wrapper (~150 LOC) |
| `Deno.errors.*` (`NotFound` 105, `PermissionDenied` 13, `NotADirectory` 4, `BadResource` 4, `AlreadyExists` 2, net errors) | `135` | **BROKEN/ABSENT** in `rt.node`/`bun`/`ant` | Map `errno` (`ENOENT`, `EACCES`, `EEXIST`, `ENOTDIR`, `ECONNREFUSED`) in `@netscript/runtime` |
| `Deno.Kv`, `Deno.KvKeyPart`, `Deno.openKv`, `Deno.KvKey`, etc. | `128` | **OUT OF SCOPE** | Multi-runtime KV adapter (`LibSQL`/`SQLite`, `Postgres`, `Redis`, `Memory`) |
| `Deno.Command`, `ChildProcess`, `CommandOutput`, `kill` | `53` | Broken stdout on Ant | `node:child_process` wrapper (`spawn`/`execFile`) |
| `Deno.cwd`, `args`, `build.*`, `exit`, `exitCode`, `execPath`, `pid`, `mainModule` | `150+` | Mostly works | `node:process` / `process.argv` / `process.platform` |
| `Deno.Signal`, `addSignalListener`, `removeSignalListener` | `27` | **BROKEN** on Node & Ant | `process.on(sig, fn)` (plus `Ant.signal` / `process.on` on Ant) |
| `Deno.stdout`/`stdin`/`stderr` | `35` | Partial (`stdin`/`stdout`) | `process.stdout`/`stdin`/`stderr` streams |
| `Deno.serve`, `NetAddr`, `ServeHandlerInfo`, `connect`, `listen` | `12` (+19 raw) | **OUT OF SCOPE** | `srvx` (Node/Deno/Bun) + `Ant.serve` adapter |
| `Deno.watchFs`, `FsWatcher`, `FsEvent` | `5` | **ABSENT** on Node/Bun/Ant | `node:fs.watch` / `chokidar` / polling fallback (already exists in `@netscript/watchers`) |
| `Deno.cron` | `3` (code) | **ABSENT** | Already abstracted in `@netscript/cron` (`MemoryCronAdapter`, Redis/Postgres/Ant.cron) |
| `Deno.Permissions`, `permissions.query*` | `5` | Always-granted stub | No-op granted outside Deno |

### 2.2 Categorization Across All 40 Workspace Members

1. **Zero / Direct via Thin `@netscript/runtime` (`env`/`fs`/`process`/`errors` — ~600 LOC Apache-2.0):**
   - `contracts` (0 refs), `auth-better-auth` (0), `auth-workos` (0), `plugin-ai-core` (0), `plugin-auth-core` (0), `plugin-directory-core` (1 test ref), `plugin-sagas-core` (1 `env.get`), `plugin-streams-core` (1 `env.get`), `ai` (1), `aspire` (1 `readTextFile`), `directory-ldap` (2 `readTextFile`), `logger` (6 `env.get`, **Note: `node:async_hooks` blocks Ant**), `prisma-adapter-mysql` (6), `config` (12), `database` (79: `env`/`fs`/`Command`), `mcp` (61: `fs`/`errors`/`env`), `plugin` (46: `fs`/`errors`/`exitCode`), `fresh-ui` (51: build-time `fs`/`args`), `bench` (18), `plugins/auth` (10), `plugins/sagas` (44: `env`/`Signal`/`cwd`), `plugins/triggers` (36: `env`/`fs`/`errors`), `plugins/workers` (60: `env`/`fs`/`cwd`), `plugins/ai` (11).
2. **Needs Multi-Runtime Adapter (`Deno.serve`, `Deno.openKv`, `Deno.watchFs`, `Deno.cron`, Vite/Fresh):**
   - `service` (40 code refs: `Deno.serve` listener, TLS files, `Deno.connect` DB probe, `Signal`, `Deno.openKv` health check -> replace with `srvx` + `node:net` + KV adapter)
   - `plugins/streams` (37 code refs: `Deno.serve` + `@durable-streams/server`/`state`)
   - `kv` (31 refs), `queue` (51 refs), `plugin-workers-core` (81 refs), `plugin-triggers-core` (10 refs), `auth-kv-oauth` (4 refs), `sdk` (32 refs): already have Redis/Memory paths in `kv`, need `Deno.Kv` types decoupled from public exports & SQLite/LibSQL/Postgres adapter for single-node local persistence without Deno KV.
   - `watchers` (31 refs) & `runtime-config` (8 refs): replace `Deno.watchFs` with `node:fs.watch` / `chokidar` (and existing `PollingStrategy`).
   - `cron` (4 refs): already abstracts `Deno.cron`; wire `node-cron` or timer/distributed lease.
   - `fresh` (10 refs + `@fresh/plugin-vite` + `jsr:@fresh/core`): Fresh 2.x SSR + `@fresh/plugin-vite` is Deno-oriented; Node/Bun multi-runtime requires Nitro/Vite-SSR or `@fresh/core` decoupling (`~2–3 person-weeks`).
   - `cli` (499 core refs + 722 `e2e` refs): uses `Deno.Command`, `Deno.errors.NotFound`, `deno compile`, `deno check --unstable-kv`, `deno doc --lint`.
3. **Hard Blockers for Ant (Tier-1 vs Tier-2):**
   - `telemetry` (10 refs + `@opentelemetry/*`) + `logger` (`AsyncLocalStorage`) + `plugin-triggers-core` (`AsyncLocalStorage`) + `plugins/auth` (`AsyncLocalStorage`) + `plugins/streams` (`AsyncLocalStorage`): **Hard blocked on Ant** because `AsyncLocalStorage` returns `undefined` after `await`.
   - Prisma (`@prisma/client` + `@prisma/adapter-pg` + native/WASM query engine) & `node:http2` / full Node crypto/TLS parity: **Unverified / high-risk on Ant** (`pg` raw TCP startup works, Prisma engine & `ldapts` & `better-auth` require full runtime verification).
   - `cli` (`deno compile` / `deno check` / `deno test`): Deno toolchain remains the authoring/dev CLI even if apps target Node/Bun/Ant.

### 2.3 Pre-RFC Engineering Effort Estimate

| Scope | Effort (Person-Weeks) | Breakdown |
| --- | --- | --- |
| **(A) Node 24 + Bun alongside Deno (Tier-1 Parity)** | **6 – 9 person-weeks** | `2–3 wks`: Apache-2.0 `@netscript/runtime` (`env`/`fs`/`process`/`errors`/`signals`/`net` + `srvx` HTTP listener replacing `Deno.serve`).<br>`2–3 wks`: Decouple `Deno.Kv` types (`kv`, `queue`, `plugin-workers-core`, `plugin-triggers-core`, `sdk`, `auth-kv-oauth`) & ship SQLite/LibSQL/Postgres local KV adapter + `node:fs.watch`/`chokidar` in `watchers` & `runtime-config`.<br>`2–3 wks`: Packaging & tooling (`packages/cli` bundle/build targets for Node/Bun alongside `deno compile`, `fresh` Vite SSR adapter, dual JSR+npm manifest generation). |
| **(B) Ant Tier-2 Edge Worker / Gateway Target** | **3 – 4 person-weeks** *(post-A)* | Wire `Ant.serve` & `Ant.signal` into `@netscript/runtime`, provide explicit request-context passing (no `AsyncLocalStorage`), restrict Tier-2 profile to stateless HTTP, JWT/HMAC, Zod validation, `pg`/`ioredis`, and SSE fan-out. |
| **(C) Ant Tier-1 Full Framework Parity** | **Blocked / 12+ person-weeks** | Blocked upstream until Ant supports `AsyncContextFrame` (`AsyncLocalStorage` across `await`/timers) and full Prisma/OTEL/Fresh compatibility. |

---

## 3. Governance, Licensing & Build-vs-Buy Audit

- **Copyleft Contagion Risk:** `@ltgc/fly-leaf@0.0.5` is licensed **`LGPL-3.0-or-later`**, and its two required JSR dependencies — `@ltgc/rochelle@0.3.5` and `@ltgc/seamstress@0.1.2` — are licensed **`LGPL-3.0-only`**. NetScript is **`Apache-2.0`**.
  - Under **LGPL-3.0 Section 4 ("Combined Works")**, statically bundling or compiling NetScript apps/binaries (`deno compile`, `bun build --compile`, `ant compile`, or single-file esbuild bundles) with an LGPL-3.0 library triggers Section 4(d): distributors must either allow runtime dynamic relinking against a user-modified Library (`4(d)(1)`) or convey relinkable object/application source (`4(d)(0)`), alongside Section 4(a)-(c) copyright notices and license copies. For commercial NetScript adopters shipping proprietary single-binary appliances, `LGPL-3.0-only` transitive dependencies are a hard procurement blocker.
- **Maturity & Maintenance Risk:** `@ltgc/fly-leaf` is version **`0.0.5`**, published `2026-12-01` by a single maintainer (`ltgcgo`, part of the *Octavia* repository), with its own README warning *"not yet ready for prime time"*. Our live testing proved `loader.mjs` and `loadAsync.mjs` crash on startup across all 3 non-Deno runtimes, `Deno.errors`/`Deno.watchFs` are absent outside Deno, `executeCleanUp` destructively deletes `globalThis.process`/`Buffer` and proxies `eval`/`Function`, and loading it on Deno reduces `/webhooks/hmac` throughput by **`-44.3%`**.
- **Build-vs-Buy Comparison:** A **~500–650 LOC NetScript-owned `Apache-2.0` `@netscript/runtime` package** (`env`, `fs`, `errors`, `process`, `signals`, `srvx` HTTP listener + `Ant.serve` adapter):
  - Zero copyleft risk (`Apache-2.0` clean).
  - Zero global `Function`/`setTimeout`/`process` monkey-patching.
  - Directly solves `Deno.serve`, `Deno.errors.*`, and `Deno.addSignalListener` — the exact APIs Fly Leaf drops.
  - Takes ~1–1.5 person-weeks to author and unit-test across all 4 runtimes.

---

## 4. DinD `1-vCPU` Performance Benchmarks (`--cpus=1.0 --cpuset-cpus=2`)

All 7 targets passed functional checks (`401`, `403`, GCRA `429`, HMAC replay/idempotency, validation `400`/`200`) with **0 errors** across all timed load bursts (`c=16`).

### 4.1 Footprint, Cold Start, Throughput & SSE Matrix

| Target | Image (MB) | Cold Start min/p50/max (ms) | Idle / Peak RAM (MiB) | Ping `/public/ping` (RPS, p50/p99) | Auth RBAC+GCRA `/protected/chirps` (RPS, Ret%) | Webhook HMAC (RPS, p50/p99) | SSE 100-Socket Fan-Out (ev/s, MiB/1k) |
| --- | ---: | --- | ---: | --- | --- | --- | --- |
| **Deno 2.9.8 (Native)** | 182.50 | 238.2 / **320.3** / 552.7 | 23.49 / 50.57 | **25,313** (0.58 / 2.34ms) | **15,093** (59.6%) | 9,085 (1.47 / 6.88ms) | 10,991 (41.1) |
| **Deno 2.9.8 (Fly Leaf preload)** | 182.34 | 318.4 / 344.8 / 355.2 | 24.09 / 51.05 | 20,929 (0.69 / 2.61ms) | 18,628 (89.0%) | **5,065** (2.44 / 13.95ms) | 7,622 (41.1) |
| **Node 24.20 (Fly Leaf + `srvx`)** | 238.97 | 386.6 / 413.2 / 509.3 | 27.82 / 239.20 | 6,818 (1.80 / 9.48ms) | 4,556 (66.8%) | 5,497 (2.33 / 19.77ms) | 10,317 (4.0) |
| **Node 24.20 (Fly Leaf + `node:http`)** | 238.97 | 291.0 / 307.1 / 314.4 | 28.52 / 100.30 | 9,895 (1.29 / 7.14ms) | 9,955 (100.6%) | 6,962 (1.98 / 6.55ms) | 12,024 (3.4) |
| **Bun 1.4.5 (Fly Leaf + `Bun.serve`)** | 240.65 | 196.9 / 211.9 / 311.3 | 12.73 / **21.14** | **28,424** (0.55 / 2.03ms) | **19,729** (69.4%) | 11,237 (1.27 / 4.53ms) | 12,331 (7.0) |
| **Ant `17.0.2f2c03cb.0` (Native)** | **14.81** | **135.8 / 141.6 / 157.7** | **2.31** / 24.61 | 23,090 (0.67 / 2.76ms) | **19,389** (84.0%) | 10,511 (1.38 / 4.31ms) | 21,122 (25.3) |
| **Ant `17.0.2f2c03cb.0` (Fly Leaf+Hono+Zod4)** | **23.21** | 199.5 / 231.6 / 249.2 | 13.83 / 42.73 | 18,609 (0.70 / 5.20ms) | 12,964 (69.7%) | **11,541** (1.20 / 5.29ms) | **24,305** (27.6) |
| *Wave Baselines (Full NetScript / Encore / Rust)* | *212 / 271 / 103* | *—* | *— / 140 / 7 MiB* | *16,726 / 18,217 / 24,900* | *3,286 / 12,402 / 24,437* | *6,535 (NS) / 13,389 (Rust)* | *67.3 MiB/1k (NS)* |

### 4.2 JSON Payload Validation (`POST /echo/validate`, `c=16`)

| Target | Standard TS `200 B` (RPS) | Standard TS `10 KB` (RPS) | `zod@4.6.7` `200 B` (RPS) | `zod@4.6.7` `10 KB` (RPS) |
| --- | ---: | ---: | ---: | ---: |
| **Deno 2.9.8 (Native)** | 18,177 | 5,897 | 16,720 | 5,928 |
| **Deno 2.9.8 (Fly Leaf preload)** | 18,745 | 6,206 | 10,219 (`-38.9%`) | 4,368 (`-26.3%`) |
| **Node 24.20 (Fly Leaf + `srvx`)** | 3,573 | 2,268 | 4,379 | 2,820 |
| **Node 24.20 (Fly Leaf + `node:http`)** | 7,700 | 4,390 | 7,977 | 3,849 |
| **Bun 1.4.5 (Fly Leaf + `Bun.serve`)** | 21,513 | **8,478** | **19,975** | **6,254** |
| **Ant `17.0.2f2c03cb.0` (Native)** | **21,690** | 4,853 | N/A (zero-dep) | N/A (zero-dep) |
| **Ant `17.0.2f2c03cb.0` (Fly Leaf+Hono+Zod4)** | 15,448 | 3,308 | 12,501 | **1,197** |
| *Wave 3 S10 NetScript Baseline (Zod 4)* | *—* | *—* | *16,926* | *7,355* |

> **Observations:**
> - Preloading Fly Leaf (`loader.mjs`) on Deno degrades HMAC webhook RPS by **`-44.3%`**, Zod 4 200B RPS by **`-38.9%`**, SSE fan-out by **`-30.6%`**, and plain `/public/ping` by **`-17.3%`**, due to global `setTimeout`/`clearTimeout` (`PoolIDMaps`) and `Function`/`eval` proxy wrappers installed by `loader.mjs` + `executeCleanUp()`.
> - On Node 24, `srvx` adds ~`31–54%` overhead vs raw `node:http` (`6,818` vs `9,895` ping RPS; `239.2 MiB` vs `100.3 MiB` peak RSS) due to Web `Request`/`Response` conversion per request.
> - On Ant, native JS validation (`21,690` 200B RPS) matches Bun (`21,513`), while `zod@4` on `10 KB` nested arrays drops to `1,197` RPS (`-64%` vs `std` on Ant) due to deep object/closure schema traversal overhead in Ant Silver.

### 4.3 `10,000`-Op API Microbenchmark (Pinned 1-vCPU DinD)

| Runtime | Native `env.get` (ns/op) | Fly Leaf `env.get` (ns/op) | Native `stat` (us/op) | Fly Leaf `stat` (us/op) | Native `readTextFile` (us/op) | Fly Leaf `readTextFile` (us/op) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Deno 2.9.8 (Native)** | 585.7 | 346.9 | 15.18 | 14.18 | 27.97 | 24.20 |
| **Deno 2.9.8 (Fly Leaf preload)** | — | 405.9* | — | 14.85* | — | 21.85* |
| **Node 24.20** | 491.7 | 395.7 | 19.24 | 23.05 (+19.8%) | 89.79 | 92.80 (+3.4%) |
| **Bun 1.4.5** | 19.4 | 5.1 | 12.18 | 13.03 (+7.0%) | 22.15 | 21.42 |
| **Ant `17.0.2f2c03cb.0`** | 184.9–244.5 | 106.9 | 17.34–19.35 | 16.04 | 48.79–51.87 | 49.82 |

*\*Note: `deno-flyleaf` initial run of `micro-runner.mjs` crashed with `ReferenceError: process is not defined` because `loader.mjs` `executeCleanUp()` deleted `globalThis.process`; re-measured using `Deno.exit(0)`.*

---

## 5. Concrete Pre-RFC Recommendation

1. **`@ltgc/fly-leaf@0.0.5`:** **SKIP.** Broken out-of-the-box preloaders (`loader.mjs`/`loadAsync.mjs`), missing core NetScript primitives (`Deno.errors`, `Deno.watchFs`, `Deno.serve`, `Deno.openKv`), broken `Deno.Command`/`addSignalListener`, `-17%` to `-44%` hot-path penalty on Deno, and `LGPL-3.0-only` transitive dependencies make it unsuitable for NetScript.
2. **Fork or Build Own (`@netscript/runtime`):** **GO (Build Apache-2.0 `@netscript/runtime`, ~600 LOC).** Target **Deno 2.9.8 + Node 24.20 + Bun 1.4.5** via `srvx` + `node:fs`/`child_process`/`process` + typed error mapping + KV/Watcher adapter separation (`6–9 person-weeks`).
3. **Ant Runtime Strategy:** **Tier-2 Edge Worker / Gateway Profile ONLY.** Package stateless HTTP APIs, HMAC webhook verifiers, edge auth/RBAC gates, and SSE fan-out hubs for `themackabu/ant` (`14.8 MB` image, `141 ms` cold start, `2.3 MiB` idle RAM, `23k` ping / `19.4k` auth / `11.5k` HMAC / `24.3k` SSE ev/s). **Exclude Ant from Tier-1 full-stack NetScript** (Fresh SSR, OTEL tracing, `AsyncLocalStorage`-backed logger/auth/streams, Prisma Postgres) until Ant implements async context propagation across `await` and timers.
