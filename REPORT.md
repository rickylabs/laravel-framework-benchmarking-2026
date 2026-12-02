# NetScript `v0.0.10` vs. Laravel Rust, Encore.ts & 5 Web Frameworks: 2026 Benchmark & Enterprise Architecture Report

> **Executive Thesis:** First, we honor the raw 1-vCPU CRUD benchmark honestly — on a 1-vCPU MySQL JSON feed loop, compiled native binaries (**`rocket` `3,448.9` RPS ceiling**, **`beego-go` `2,992.4` RPS**, **`laravel-rust` `1,974.7` ramp / `1,986.7` ceiling**) and Rust-accelerated **`encore-ts` (`1,438.8` knee / `1,475.3` post-knee / `1,512.8` tail RPS)** outperform both uncompiled **`netscript-deno` (`1,174.7` RPS)** and compiled **`netscript-deno-compiled` (`1,122.0` RPS)** — with Encore also beating NetScript on matched MySQL latency and every AI build-cost metric in our 3-lane trial.
>
> **Then we ask the question that decides real 2026 engineering budgets:** *Where does **PostgreSQL 18** flip the runtime balance (`netscript-deno-pg` **`1,258.6` RPS** vs `encore-ts-pg` **`609.9` RPS** with **`24.5×` tighter p99 latency at `~500 RPS`**), how does **`EMFILE` (`ulimit -n`) + Bundle-First AOT** cut NetScript's container footprint (`622.7 -> 190.0 MB` image, `670.3 -> 357.9 MiB` peak RAM) without crashing, and when does NetScript's **contract-first enterprise architecture** (`OpenAPI 3.1`, typed SDK, GCRA quotas, revocable SSE proxy, queues/sagas, Aspire, AI tooling) outweigh raw single-endpoint throughput?*

---

## 1. Benchmark Scope, Hardware Topology & Fairness Caveats

All implementations ran sequentially on an isolated Docker daemon (`framework-bench-dind`) behind a uniform `nginx:1.27-alpine` reverse proxy (`gzip on`, `gzip_comp_level 4`, `Vary: Accept-Encoding`):

- **Hardware & SMT Pinning (`harness/run-app.ts`):** Host CPU is `AMD Ryzen 7 255` (`8` physical cores / `16` threads, frequency scaling `~0.41–4.97 GHz`):
  - **App container:** `1.0` dedicated vCPU (`--cpus=1.0 --cpuset-cpus=2`, SMT sibling core left idle), `4 GiB` RAM, no swap.
  - **Nginx proxy:** `2.0` vCPUs on **`cpuset=3,11` (= `1` physical core / `2` hyperthreads)**, `1 GiB` RAM, Docker default soft **`nofile=1024`** (~`1,012` concurrent proxied connections max before Nginx logs `24: No file descriptors available` / k6 hits a steady `~986`-timeout plateau per 10s window above saturation).
  - **Database (`MySQL 8.4` / `PostgreSQL 18`):** `4.0` vCPUs (`cpuset=4,5,12,13` = `2` physical cores), `4 GiB` RAM.
  - **`k6 v2.3.0` generator:** `2.0` vCPUs (`cpuset=6,7` = `2` physical cores), `8 GiB` RAM.
- **Metrics Cadence & Profiles (`results/summary.json`, `43` k6 runs):**
  - `stats.jsonl` samples via `docker stats --no-stream` + `1s` sleep (**~`3.5s` actual cadence**).
  - `steady`: `50` RPS for `5m` (`k6/benchmark.js`: 50% feed, 20% next page, 10% previous page, 20% detail).
  - `ramp`: `1 -> 2,000` RPS over `20m` (`k6/benchmark.js`, highest full 10s window with `0` HTTP failures; note `ramp` caps target rate at `2,000` RPS, forcing top compiled apps into a ~`2,000` RPS tie).
  - `ceiling` (`3×` repeats, `100 -> 10,000` RPS over `3m` via `extended/k6/benchmark-ceiling.js`): `+55 RPS/s` steps ~`550` RPS per 10s bucket (hence why Step 2 also ran full 20m `ramp` on `netscript-deno-pg`, `netscript-deno-compiled-pg`, and `encore-ts-pg` to eliminate `ceiling` quantization!).
  - `coldstart` (`30` trials/app), `builds` (cold Docker `--no-cache`, `5` clean vs incremental `GET /foo` pairs, `10` edit->check trials), plus **Extended NetScript Showcases (`n=1` bursts, E3 & E4)** and **Step 1.5 3-Lane Paired AI Build Trial**.
- **Sanity & Infrastructure Boundaries (`harness/analyze.ts`):**
  1. **Every `steady` run across all `13` targets achieved `PASS` (`0` HTTP/check failures).**
  2. Above `~2.7k–3.4k` RPS in `ceiling`, **both 1-core `proxy` (`205–206%` CPU) and `k6` (`162–206%` CPU) saturated alongside `rocket`, `beego-go`, and `laravel-rust-pg`**, making top native `ceiling` ordering generator/proxy-limited.
  3. In `ramp`, **`encore-ts` (`w=89`, `1,475.3` RPS @ `417.04 ms` p50) and `encore-ts-pg` (`w=38`, `609.9` RPS @ `1,245.16 ms` p50)** reflect *post-knee* `0`-fail spike windows behind queued backlog (compare `encore-ts` pre-knee `w=86` `1,438.8` RPS @ `10.13 ms` p50!).

---

## 2. Phase A & B + Post-Fable Compiled AOT Results (MySQL 8.4 — 1 vCPU)

### 2.1 Throughput, Latency & Saturation (`results/summary.json`)

| Rank | App (`mysql:8.4`) | Steady 50 RPS p50 / p95 / p99 (ms) | Steady CPU% / Peak RAM (MiB) | Ramp (1->2k) Winning RPS | Ramp Win p50 / p95 / p99 (ms) | Ceiling 3-Run Median RPS (Min–Max) | Ramp App Peak CPU% / RAM (MiB) |
|---|---|---|---:|---:|---|---:|---:|
| **1** | **`rocket`** (`0.5`) | `1.45 / 2.93 / 4.50` | `2.8% / 4.6` | `1,991.4` (`0` fails) | `1.46 / 19.04 / 33.80` | **`3,448.9`** (`3,394.7–4,196.2`)* | `77.9% / 12.8` *(ceil: `68.3`)* |
| **2** | **`beego-go`** (`2.x`) | `1.38 / 2.13 / 3.10` | `2.9% / 11.4` | **`1,991.5` (`PASS`)** | `1.04 / 14.93 / 31.66` | **`2,992.4`** (`2,979.2–3,227.0`)* | `70.4% / 29.0` *(ceil: `166.4`)* |
| **3** | **`laravel-rust`** (`0.1.0`) | `1.59 / 2.92 / 3.55` | `3.1% / 9.1` | `1,974.7` (`0` fails) | `1.76 / 32.22 / 63.35` | **`1,986.7`** (`1,961.1–2,499.1`) | `90.6% / 36.7` *(ceil: `116.5`)* |
| **4** | **`encore-ts`** (`mysql2`) | `2.35 / 4.30 / 5.69` | `8.0% / 67.8` | **`1,475.3`** *(knee: `1,438.8`)* | `417.04 / 597.38 / 681.18` *(knee `10.13`)* | — | `103.7% / 264.6` |
| **5** | **`netscript-deno`** (source) | `2.55 / 5.52 / 9.30` | `15.3% / 359.5` | **`1,174.7`** | `4.29 / 44.27 / 67.56` | — | `103.3% / 670.3` |
| **6** | **`netscript-deno-compiled`** *(post-Fable)* | `2.54 / 5.01 / 8.13` | `11.8% / 178.1` | **`1,122.0`** *(`ExitCode: 0`)* | `5.70 / 73.19 / 97.81` | — | `104.3% / 357.9` |
| **7** | **`rails`** (`8.1`) | `4.01 / 11.35 / 25.76` | `34.7% / 122.7` | **`461.9`** | `109.27 / 341.29 / 370.97` | — | `104.0% / 182.2` |
| **8** | **`django-drf`** (`5.2`) | `6.12 / 14.42 / 20.47` | `27.8% / 96.1` | **`271.9`** | `1,379.13 / 1,783.72 / 1,801.56` | — | `103.6% / 98.2` |
| **9** | **`laravel-php`** (FrankenPHP) | `11.03 / 23.47 / 24.33` | `51.6% / 117.4` | **`166.5`** | `481.13 / 734.80 / 760.46` | — | `104.1% / 197.6` |

*\*Proxy (`205–206%`) and k6 (`205–206%`) saturated alongside the app in `rocket` & `beego-go` ceiling runs.*

### 2.2 Equal-Load Matched-RPS Latency (`results/equal-load-latency.json` — MySQL `ramp`, Zero-Fail Windows)

| Matched Target | `rocket` (p50 / p95 / p99 ms) | `laravel-rust` (p50 / p95 / p99) | `beego-go` (p50 / p95 / p99) | **`encore-ts`** (p50 / p95 / p99) | **`netscript-deno`** (p50 / p95 / p99) | **`netscript-deno-compiled`** (p50 / p95 / p99) |
|---|---:|---:|---:|---:|---:|---:|
| **`~500` RPS** | `1.33 / 3.12 / 4.90` | `1.30 / 2.85 / 5.95` | `1.18 / 2.91 / 5.76` | `1.81 / 4.33 / 10.81` | `1.98 / 6.03 / 15.78` | `2.07 / 7.88 / 25.51` |
| **`~926` RPS** | `1.01 / 2.83 / 8.56` | `1.03 / 3.54 / 9.78` | `1.13 / 3.49 / 7.65` | **`1.79 / 11.30 / 18.82`** | `1.84 / 9.37 / 28.20` | `2.54 / 74.14 / 96.76` |
| **`~975` RPS** | `0.96 / 3.34 / 16.59` | `1.09 / 3.48 / 6.96` | `1.15 / 4.03 / 13.40` | **`1.65 / 10.12 / 16.68`** | `3.02 / 57.44 / 123.06` | `2.61 / 23.69 / 34.75` |
| **`~1,139` RPS** | `1.05 / 4.06 / 10.49` | `1.04 / 4.40 / 12.12` | `1.15 / 6.49 / 20.88` | **`1.76 / 12.73 / 21.12`** | `2.93 / 27.63 / 40.96` | `5.70 / 73.19 / 97.81` *(@1122)* |
| **`~1,450` RPS** | `0.99 / 6.72 / 14.27` | `1.15 / 8.08 / 15.42` | `0.98 / 7.35 / 21.38` | **`10.13 / 61.54 / 86.14`** *(@1438.8)* | *(saturated)* | *(saturated)* |

**What Phase A + B + Equal-Load Data Prove Honestly:**
- **Native Rust & Go own raw MySQL 1-vCPU CRUD:** `rocket`, `beego-go`, and `laravel-rust` maintain **`~1.0–1.8 ms` p50 up to 1,975 RPS** at `4.6–36.7 MiB` RAM. (`laravel-rust` beats `laravel-php` by measured **`11.9×`** on `ramp`.)
- **Encore.ts cleanly outperforms NetScript on MySQL throughput AND equal-load tail latency:** At matched zero-fail loads (`~926`, `~975`, `~1,139` RPS), **`encore-ts` delivers faster median latency and up to `7.4×` tighter p99 (`16.68` vs `123.06 ms` at `~975` RPS)**, holds `+22.5%` higher knee RPS (`1,438.8` vs `1,174.7` RPS — NetScript trails Encore's knee by `18.4%`), sustains **`1,512.8` RPS** vs NetScript's **`1,104.5` RPS** across post-saturation tail windows (`w=90..118`), and uses **`2.5×` less peak RAM (`264.6` vs `670.3 MiB`)**.
- **NetScript still demolishes dynamic monoliths:** `netscript-deno` delivers **`7.1×` `laravel-php`**, **`4.3×` `django-drf`**, and **`2.5×` `rails`**.

### 2.3 Actual Resource Footprint, Cold Start, Builds & `EMFILE` Before/After (`results/coldstart`, `results/builds`)

| App | Image (MB) | Idle RAM (MiB) | Cold-Start p50 / p95 / p99 (ms, 30t) | Cold Docker (s) | Clean -> Inc Build (s) | Edit->Check Loop p50 / p95 (ms, 10t)* | API SLOC |
|---|---:|---:|---|---:|---:|---|---:|
| **`rocket`** (MySQL) | **`93.5`** | **`1.5–2.2`** | `170 / 222 / 268` | `79.96` | `46.69 -> 1.24` (`37.6×`) | `cargo check`: `335.0 / 408.1` | `427` (`14`f) |
| **`laravel-rust`** (MySQL) | `116.2` | `6.6–7.7` | **`131`** / `200` / `437` | `117.04` | `67.74 -> 1.87` (`36.2×`) | `cargo check`: `391.4 / 414.8` | **`154`** (`18`f) |
| **`laravel-rust-pg`** (PG) | `117.2` | `6.6` | **`132`** / `148` / `271` | — | — | *(same crate)* | **`154`** (`18`f) |
| **`beego-go`** (MySQL) | `1,558.0`** | `5.1–7.1` | `136 / 197 / 335` | `39.24` | `12.89 -> 0.78` (`16.6×`) | `go build`: **`109.5 / 135.1`** | `391` (`12`f) |
| **`encore-ts-pg`** (PG) | `271.6` | `16.2–17.1` | `170 / 245 / 390` | — | — | *(see Encore MySQL)* | `548` (`13`f) |
| **`encore-ts`** (MySQL) | `275.3` | `24.3–25.0` | `231 / 314 / 374` | `36.30` | — | `tsc --noEmit`: `574.8 / 668.3` | `440` (`12`f) |
| **`netscript-deno-compiled-pg`** | **`189.1`** | `68.6–69.5` | `327 / 485 / 565` | `34.99` | — | *(Deno check)* | `1,645` |
| **`netscript-deno-compiled`** | **`190.0`** | `93.3–94.8` | `362 / 610 / 683` | `34.29` | — | *(Deno check)* | `1,400` |
| **`netscript-deno`** (source) | `622.7` | `175.3–178.6` | `780 / 1,095 / 1,190` | `32.52` | — | `deno check`: **`930.3 / 1,006.9`** | `2,152` |
| **`netscript-deno-pg`** (source) | `624.9` | `151.5–153.1` | `813 / 1,128 / 1,216` | — | — | *(same workspace)* | `1,645` |
| **`django-drf`** | `435.1` | `82.7–85.7` | `646 / 802 / 1,057` | **`22.51`** | — | `py_compile+check`: `271.8 / 314.3` | `231` (`17`f) |
| **`rails`** | `582.6` | `97.9` | `1,771 / 1,968 / 2,034` | `37.22` | — | `ruby -c+zeitwerk`: `595.0 / 629.6` | `231` (`29`f) |
| **`laravel-php`** | `712.4` | `105.1–113.4` | `610 / 709 / 814` | `32.03` | — | `php -l+route:cache`: `209.1 / 237.9` | `902` (`27`f) |

*\*Non-equivalent check depth (`harness/bench-builds.ts:313-368`): PHP/Python/Rails run single-file syntax + framework boot checks, whereas Go/Rust/Encore/NetScript perform full static type checking or compilation. \*\*`beego-go` retains full Go SDK + `bee` CLI for `cloud-migrate.sh`.*

**The `EMFILE` Root-Cause Proof & Compiled Evolution (`results/archive-v8-256mb/` -> `archive-pre-fable-compiled/` -> `emfile-proof/` -> Post-Fable Step 2):**
Using NetScript's production compilation pattern (`compile-bundler.ts` tree-shaking `@prisma/client` to **1 WASM engine**: `9.67 MiB` MySQL / `8.83 MiB` PG bundle -> `109.83 / 108.97 MiB` binary in custom `netscript-deno/scripts/build-compiled.ts`) shrunk images by **-69.5% (`622.7 -> 190.0 MB`, beating Encore's `275.3 MB`)** and cold-starts **2.15×–2.49×**. Yet pre-Fable compiled binaries crashed under load even after lifting V8's heap limit from `256 -> 1024 MB`:
- **Reproduced Proof (`results/diagnostics/emfile-proof/`):** Running `chirper-netscript-compiled:pre-fable` (`ceiling` r1) killed the app in **27s** (`Status: "exited"`, `ExitCode: 1`, `OOMKilled: false`) with **`error: Uncaught (in promise) Http: Error: Too many open files (os error 24) at ext:deno_http/00_serve.ts:1:18555`**. Why? `deno run` raises soft `nofile` to container hard limit (`524,288`), whereas `deno compile` binaries stay at Docker's soft `ulimit -Sn 1024`!
- **Post-Fable R1b+R2 Fix Validated:** Raising `ulimit -n "$(ulimit -Hn)"` (`524,288` verified on PID 1) + heap-only `--max-old-space-size=1024` (removing `--single-threaded`) eliminated overload exits completely (`Status: "running", ExitCode: 0, OOMKilled: false` on both 20m `ramp` runs):

| Variant / Stage (`mysql:8.4` `ramp`) | `app-exit.json` | Steady Peak RAM | Ramp Win RPS | Ramp Win p50 (ms) | Ramp Peak RAM | Total OK Requests |
|---|---|---:|---:|---:|---:|---:|
| **`netscript-deno`** (source, `deno run`) | Alive (`ExitCode: 0`) | `359.5 MiB` | `1,174.7` | `4.29` | `670.3 MiB` | `957,371` |
| Compiled `256 MB` (`archive-v8-256mb/`) | Crashed (`343.6 MiB`) | `223.3 MiB` | `1,075.3` | `2.19` | `343.6 MiB` (`pids:0`) | `363,567` |
| Compiled `1024 MB` pre-Fable (`archive-pre-fable-compiled/`) | Crashed (`EMFILE`) | `229.7 MiB` | `1,041.6` | `232.78` | `635.9 MiB` (`pids:0`) | `336,214` |
| **Compiled Post-Fable R1b+R2 (`ulimit -n` + no `--single-threaded`)** | **Alive (`ExitCode: 0`)** | **`178.1 MiB` (-50.5%)** | **`1,122.0` (+7.7%)** | **`5.70`** | **`357.9 MiB` (-46.6%)** | **`829,589` (2.47×)** |

*(Also recorded in `AGENT_DX_LOG.md` §7.2–7.3: custom `build-compiled.ts` removed Prisma's CLI and exposed `@netscript/prisma-adapter-mysql@0.0.10` omitting `allowPublicKeyRetrieval` against cold TCP `mysql:8.4`; and in a 2-flag `n=1` 2k-req burst test, removing Windows `--optimize-for-size` + `--no-sparkplug` raised burst throughput `598.5 -> 1,056.1` MySQL / `606.4 -> 1,018.1` PG.)*

---

## 3. Phase C + Post-Fable Step 2: Native PostgreSQL 18 & NetScript Signature Workloads

### 3.1 Native PostgreSQL 18: Unquantized 20m `ramp`, `ceiling` & Equal-Load Latency (`results/summary.json`, `results/equal-load-latency.json`)

| Stack (`postgres:18`) | Steady 50 RPS p50 / p95 / p99 | Steady RAM | **Ramp (1->2k, 20m) RPS** | Ramp p50 / p95 / p99 (ms) | Ramp OK Reqs / Peak RAM | Ceiling 3x Med RPS | Cold-Start p50 | Image |
|---|---|---:|---:|---|---:|---:|---:|---:|
| **`laravel-rust-pg`** | `1.42 / 2.58 / 4.17` | `8.8 MiB` | *(ran ceiling)* | — | — / *(ceil `115.7`)* | **`2,750.8`** *(`2,372–3,173`)* | **`132 ms`** | `117.2 MB` |
| **`netscript-deno-pg`** | `2.50 / 4.73 / 6.81` | `314.2 MiB` | **`1,258.6`** *(`ExitCode: 0`)* | **`3.33 / 45.12 / 63.19`** | **`986,013`** / `645.0 MiB` | `919.9` | `813 ms` | `624.9 MB` |
| **`netscript-deno-compiled-pg`** *(R1b+R2)* | `2.68 / 5.35 / 6.37` | **`145.2 MiB`** | **`1,042.4`** *(`ExitCode: 0`)* | **`1.92 / 18.19 / 29.33`** | **`867,941`** / **`299.6 MiB`** | *(pre-Fable `912.8`)* | **`327 ms`** | **`189.1 MB`** |
| **`encore-ts-pg`** (`SQLDatabase`) | `3.73 / 8.60 / 11.24` | `61.1 MiB` | **`609.9`** *(post-knee)* | `1,245.16 / 1,458.60 / 1,472.36` | `637,095` / `329.3 MiB` | `365.5` | `170 ms` | `271.6 MB` |

**PG 18 Equal-Load `ramp` Windows (`results/equal-load-latency.json`):**

| Matched Target | `netscript-deno-pg` (p50 / p95 / p99 ms) | `netscript-deno-compiled-pg` (p50 / p95 / p99) | `encore-ts-pg` (p50 / p95 / p99) |
|---|---:|---:|---:|
| **`~442` RPS** | **`1.78 / 4.31 / 7.65`** | `1.99 / 5.62 / 15.60` | `3.58 / 9.12 / 14.45` |
| **`~500` RPS** | **`1.87 / 5.40 / 11.05`** | `1.96 / 6.15 / 17.46` | `5.87 / 238.90 / 270.42` *(504.8 RPS — **`24.5×` worse p99**)* |
| **`~975` RPS** | **`1.92 / 11.92 / 30.71`** | `2.16 / 21.26 / 30.61` | *(saturated well below 975)* |
| **`~1,042` / `~1,142`** | **`1.92 / 16.93 / 31.29`** *(@1,141.5)* | `1.92 / 18.19 / 29.33` *(@1,042.4)* | *(saturated)* |

**Why PG 18 Reverses the MySQL Result:** `netscript-deno-pg` (`1,258.6` RPS, `+7.1%` over NetScript MySQL) uses `@prisma/adapter-pg` (`pg` `rowMode: 'array'` batching all 50 rows in one native resolution + `relationJoins`) and cuts `steady` RAM / beats `encore-ts-pg` (`609.9` post-knee RPS, `~480–505` knee) by **`>2×` winning RPS and `24.5×` lower p99 latency at `~500` RPS**. Conversely, `encore-ts-pg/chirps/chirps.ts` uses Encore's `for await (const row of db.query<ChirpJoinRow>...)` async generator, streaming **50 rows one-by-one across Encore's Rust -> N-API boundary** + sequential `COUNT(*)`, saturating 1 vCPU early (`compiled-pg` also beat `encore-ts-pg` **`1.71×`** at `189.1 MB` image / `299.6 MiB` RAM!).

### 3.2 NetScript Signature Enterprise Workloads (`n=1` Single-Burst Showcases, `results/extended/`)

| Benchmark (`n=1` burst, scope noted) | Measured Result | Balanced Architectural & Contention Evidence |
|---|---|---|
| **E3a: `in-process-vs-http.json`** (`MemoryChirpsRepository`, no network) | Detail `c=32`: **`4,703.8` vs `3,919.5` RPS (`1.20×`)**, p50 `6.26` vs `7.49 ms`; List `c=32`: **`6,718.4` vs `6,499.2` (`1.03×`)**; `c=1`: `391.3` vs `379.5` (`1.03×`). | `@netscript/sdk/in-process` executes Hono/oRPC + Zod + policy via `AsyncLocalStorage.snapshot()` at **`1.03×–1.20×`** HTTP loopback. *(Author RFC `0011` claims `5.6×–7.8×` for direct `createRouterClient`; not benchmarked here.)* |
| **E3b: `sse-fanout.json`** (`RFC 0009`, `100` subs) | **`4,000 / 4,000` events** in **`428.26 ms` (`9,340.0 events/s`; p50 `4 ms`, p99 `24 ms`)**. | Verified `401`, `403`, and pre-delivery revocation block (`revokedBeforeDeliveryBlocked: true`). |
| **E3c: `rate-limit-overhead.json`** (`RFC 0008`, `MemoryChirpsRepository`) | `429 RATE_LIMITED + Retry-After: 4` verified. `c=16` Memory GCRA: `15,392.5` vs `15,692.4` baseline; `c=1` `8,203.7` vs `7,888.1` (`-5.3 us/req` noise); SQLite KV CAS added `+567.2 us/req` (`1,441.0` RPS). | Sub-20 us Memory GCRA overhead vs measurable `~0.57 ms/req` SQLite KV atomic CAS cost. |
| **E3d: `queue-throughput.json`** (`@netscript/queue`, Deno KV) | Zod guard rejected invalid job; zero-IO `400` jobs seq `718.0` vs parallel `c=8` `629.4` jobs/s; `4 ms` timer-sleep I/O `200` jobs seq `180.4` vs parallel `c=8` `773.9` jobs/s. | Demonstrates schema-validated enqueue + `createParallelQueue` concurrent drain when handlers await I/O timers (`0.88×` when zero-IO). |
| **E4: `enterprise-workload-e4.json`** (1-vCPU container, `2,000` reqs `c=16`, `60/15/15/10` mix, `20` SSE subs) | **HTTP REST `1,044.14` RPS** (p50 `9.74` / p95 `52.50 ms`); **In-Process BFF `1,001.77` RPS** (**`0.96×` aggregate**; p50 `0.467` / **p95 `97.82 ms`**); `0` unexpected fails (`1500x 200`, `300x 201`, `60x 401`, `40x 403`, `40x 422`, `60x 429`); `601` queue jobs (`0` DLQ); `3,260` SSE frames (`p50 15 ms`). | **Balanced takeaway:** In-process cut **read p50s (`0.424` vs `9.06 ms` feed; `0.222` vs `5.63 ms` detail)** cleanly, **but aggregate BFF RPS was `0.96×` HTTP, overall `p95` was higher (`97.82` vs `52.50 ms`), and `authWrites` p50 doubled (`86.65` vs `44.60 ms`)** due to SQLite KV write locking! |

---

## 4. Code Quality, SLOC, Type Safety & 24-Axis Feature Parity

Full details: [`analysis/code-audit.md`](analysis/code-audit.md), [`analysis/feature-matrix.md`](analysis/feature-matrix.md), [`analysis/rfc-and-patterns.md`](analysis/rfc-and-patterns.md), and [`analysis/metrics.json`](analysis/metrics.json).

1. **SLOC & Verbosity Reality:** `laravel-rust` leads 2-GET compactness at **`154` SLOC (`94` domain/DB SLOC)** vs **`231`** (`rails`, `django-drf`), **`391–427`** (`beego-go`, `rocket`), **`440 / 548`** (`encore-ts` MySQL / PG), **`902`** (`laravel-php`, `792` config skeleton), and **`1,400 / 1,645` SLOC** (`netscript-deno` MySQL / PG slices; `2,152` dual-DB workspace). Even on the fuller Step 1.5 enterprise spec, NetScript stayed highest (`956` hand SLOC vs `767` Laravel Rust vs `441` Encore).
2. **MySQL vs. PG Reality for Encore.ts:** Encore's `SQLDatabase` is **PostgreSQL-only** (`encore-ts-pg` delegates pooling to `SQLDatabase` cleanly with manual TS row DTOs, scoring `3.8/5` SOLID); running on MySQL forced `encore-ts` to bypass Encore's DB runtime via raw `mysql2` strings and unchecked generics (`3.5/5` SOLID). NetScript maintains uniform Hexagonal Ports & Adapters across both (`5/5` SOLID).
3. **Enterprise Capability Breadth (`v0.0.10` + RFCs `0000–0013`):** NetScript uniquely derives REST + oRPC + OpenAPI 3.1 + Scalar + typed SDK + `in-process` BFF + contract policies (`RFC 0011`/`0012`) from one Zod 4 source, alongside GCRA quotas (`RFC 0008`), per-batch revocable SSE (`RFC 0009`), transactional outbox (`RFC 0003`), compensating sagas, Fresh UI (`RFC 0010`), GPUIX (`RFC 0007`, *vendor-cited ~50% webview RAM*), and polyglot workers (`RFC 0000-*`, *vendor-cited `4.9–6.8 ms` native workers / `17.6×` FFI speedup; unbenchmarked here*).

---

## 5. AI Economics, Retrieval Benchmark & Step 1.5 Paired Live Trial

Full details: [`analysis/ai-economics.md`](analysis/ai-economics.md), [`analysis/retrieval-bench.ts`](analysis/retrieval-bench.ts), [`analysis/retrieval-bench-results.json`](analysis/retrieval-bench-results.json), and [`netscript-deno/AGENT_DX_LOG.md`](netscript-deno/AGENT_DX_LOG.md).

### 5.1 Static Knowledge Retrieval vs. Live Paired Reality (`results/ai-bench/summary.json`)

- **Static Targeted Retrieval (`5` Enterprise Tasks, `analysis/retrieval-bench.ts`):** NetScript (`26`-tool MCP + `deno doc --filter` + Skills) used **`85,788` context bytes (~`21,443` est. tokens)** across `20` trips (`97.4%` smaller than `3.26 MB` `llms-full.txt`), vs **`114,434 B` / `166,694 B`** (`1.94×` larger incl. `llms.txt`) for Encore.ts and **`389,768 B` (~`97,426` est. tokens)** (**`4.54×` larger**) for Laravel Rust's skills + full markdown `docs/*.md`.
- **Step 1.5 — 3-Lane Paired Live AI Build-Cost Trial (`flash` / `gemini-4-hydrogen-tiered-high`, `n=1` concurrent shared host):**
  - *Methodological caveats:* All 3 lanes self-reported `iterationsToGreen: 5` and scored **`10/10` (`100%`)** including `--after-restart` (`id=56`) with `0` isolation violations. Note **`laravel-rust 0.1.0`** ran the Docker benchmark while **`Laravel for Rust 0.1.4`** ran the AI starter inside Docker DinD via `bash ./rust-dind.sh` (`results/ai-bench/lane-laravel-rust.json:5-13`) rather than host `cargo`.

| Metric | **Encore.ts `v1.58.10`** | **NetScript `v0.0.10`** | **Laravel for Rust `0.1.4`** |
|---|---:|---:|---:|
| **Frozen Conformance + Restart** | **`10 / 10`** | **`10 / 10`** | **`10 / 10`** |
| **Wall Clock Time** | **`317.0 s`** (`5m 17s`) | `440.0 s` (`7m 20s`) | `562.0 s` (`9m 22s`) |
| **Assistant Turns / Tool Calls** | **`46` turns / `74` tools** (`28` shell) | `55` turns / `119` tools (`34` shell) | `85` turns / `158` tools (`74` shell) |
| **Skill / Docs Reads** | **`3`** | `12` | `33` |
| **Uncached + Output Tokens** | **`336,965`** (`337.0k`) | `371,946` (`371.9k`) | `467,836` (`467.8k`) |
| **Total Logged Tokens (incl. cache reads)** | **`5,214,304`** (`5.21M`) | `10,433,914` (`10.43M`) | `19,535,722` (`19.54M`) |
| **Hand-Authored Code SLOC** | **`441`** (`11`f, `+346` gen OpenAPI; `195` raw SQL) | `956` (`17`f; `98,208` workspace lines) | `767` (`18`f, incl. `173` hand `openapi.rs`) |

**Symmetric Empirical Findings:**
1. **Encore.ts beat NetScript on every AI build-cost metric (`9.4%` fewer uncached+output tokens `337.0k` vs `371.9k`, `50.0%` fewer total logged tokens `5.21M` vs `10.43M`, `28.0%` faster `317s` vs `440s`, `46` vs `55` turns, `441` vs `956` SLOC):** Explicitly, our static retrieval benchmark (`1.94×` NetScript edge) **did NOT predict live Flash performance** (`3` Encore doc reads vs `12` NetScript), because Encore's concise decorator pattern needed minimal scaffolding while NetScript lacked `--api-only` (`98,208` lines incl. `81,684`-line `tokens.json`) and coupled `chirps.contract.ts` edits into `apps/ai-bench-netscript-web/lib/scaffold-records.ts`! (Encore's trade-off: hand-writing `195` lines of `node:sqlite` raw SQL + fixed-window throttling.)
2. **NetScript beat Laravel for Rust (`0.1.4`) decisively (`21.7%` faster `440s` vs `562s`, `35.3%` fewer turns `55` vs `85`, `20.5%` fewer uncached+output tokens `371.9k` vs `467.8k`, `46.6%` fewer total logged tokens `10.43M` vs `19.54M`):** Laravel Rust needed `33` doc reads and a `173`-line hand-authored `openapi.rs`, contradicting a naive "LLMs make Rust equally cheap to build" thesis.

---

## 6. Summary: Where NetScript Must Improve & Where It Leads

- **Must Improve:**
  1. **MySQL Adapter (`@netscript/prisma-adapter-mysql@0.0.10`):** Forward `allowPublicKeyRetrieval` / TLS options (cold plain-TCP `mysql:8.4` crashes otherwise), fix `connectionLimit: config.poolSize ?? 1` default & `WITH ... SELECT` CTE handling, and switch from `inferFieldsFromRows` + `mapRow` object/regex loops to `mysql2` real `[rows, fields]` / array mode.
  2. **Adapter / V8 / Worker Ergonomics:** Forward `poolSize` (`max`) + `adapterName` in `PostgresAdapter`, stop copying Windows `v8-profiles.ts` defaults (`256 MB`, `--no-sparkplug`, `--single-threaded`) to Linux API containers *(Note: compiled `ulimit -n` + heap `1024 MB` crash fix was just validated cleanly in R1b+R2!)*, ship multi-isolate worker pooling & trim `wireRpc` allocations (`RFC 0012`/`0013`).
  3. **AI-Agent & CLI Paper Cuts:** Add `--api-only` / `--headless` to `netscript init`, index sub-workspace packages in `agent init --with-docs`, stop duplicating MCP JSON-RPC responses (`content[].text` + `structuredContent`), improve `deno check` loop ergonomics (`930.3 ms` p50), preserve nested types in `search_exports`, align `@netscript/logger` (`LOG_LEVEL`), and ship `RFC 0004` + `RFC 0006`.
  4. **Borrow Best Competitor Patterns:** From `laravel-rust`: typed column/pagination macros & single-binary CLI ergonomics; from `encore-ts`: Rust/FFI driver & HTTP boundary acceleration, zero-config `SQLDatabase`, and live infra graph; from `beego-go`: per-query timeouts; from `rails`: zero-broker DB/KV defaults.
- **Where NetScript Leads:** Single-contract REST + RPC + OpenAPI 3.1 + Scalar + SDK + `in-process` BFF; **`2.06×` faster PG 18 `ramp` (`1,258.6` vs `609.9` RPS) and `24.5×` tighter p99 at `~500` RPS than `encore-ts-pg`**; mathematical GCRA quotas, per-batch revocable SSE (`9,340 events/s`), Aspire 17 + Fresh UI + GPUIX, polyglot roadmap, and `20.5%–46.6%` lower AI build tokens than Laravel Rust.

---

## 7. Independent Reviews, Post-Fable Adjustments & Honest Opinions

### Claude Fable 5.2 xhigh Review

Claude Fable 5.2 (`xhigh`) conducted a rigorous adversarial audit across `analysis/*`, `REPORT.md`, `harness/*`, and raw `results/*` logs and surfaced six substantive corrections & root causes:
1. **Compiled Binary Death Mechanism (`EMFILE`, not `--single-threaded` alone):** Diagnosed why `netscript-deno-compiled` exited (`pids: 0`) even at `1024 MB` V8 heap — `deno run` raises soft `nofile` to `524,288` at startup whereas `deno compile` binaries stay at Docker's soft `ulimit -Sn 1024` and crash with `os error 24` (`EMFILE`).
2. **Equal-Load MySQL Latency Reversal:** Demonstrated from `results/equal-load-latency.json` that `encore-ts` (`1.65–1.79 ms` p50, `16.7–21.1 ms` p99 at `~926–1,139` RPS) was faster with much tighter tail latency than `netscript-deno` (`1.84–3.02 ms` p50, `28.2–123.1 ms` p99), and that `encore-ts`'s `1,475.3` RPS winning window was a post-knee spike (`w=89` @ `417 ms` vs knee `w=86` `1,438.8` @ `10.1 ms`).
3. **Hardware, Polling & Harness Limits:** Corrected `proxy` (`cpuset=3,11`) from 2 cores to **1 physical core / 2 hyperthreads**, noted `docker stats --no-stream` + `1s` polling (~`3.5s` cadence), Nginx's `nofile=1024` saturation boundary (`~986` timeout plateau), and `proxy`/`k6` saturation in native `ceiling` runs.
4. **PG `ceiling` Quantization:** Flagged `ceiling`'s `+550` RPS/bucket quantization and called for full 20m `ramp` runs on `netscript-deno-pg`, `netscript-deno-compiled-pg`, and `encore-ts-pg`.
5. **AI Economics & Retrieval Prediction Failure:** Flagged symmetric token reporting (`Encore` `-9.4%` uncached+output / `-50.0%` total vs NetScript), showed static retrieval (`1.94×`) failed to predict live Flash outcomes (`3` vs `12` doc reads), and noted `n=1` shared-host caveats, DinD `./rust-dind.sh` wrapper, non-equivalent edit-check depth, and `0.1.0` vs `0.1.4` version differences.
6. **Overstatement Cleanup:** Separated unprofiled JS/adapter hypotheses from verified defects (`allowPublicKeyRetrieval`, `poolSize: 1` default, `PostgresAdapter`), separated vendor RFC claims (`5.6×–7.8×` Link, `RFC 0000-*` FFI `17.6×`, `RFC 0007` RAM) from measured benchmarks, corrected `~18×` -> `11.9×`, dropped `amortizes cleanly` SLOC framing, GCRA noise claims, and trivial `4.29×` 4ms-sleep queue framing, and removed unused `createPostgresAdapter` dead code.

### Post-Fable Adjustments & Re-Bench Results

Every actionable Fable 5.2 engineering fix (R1b, R2, R3, R4, plus `database/postgres/mod.ts` cleanup) was implemented and re-benchmarked cleanly (`#57`–`#62`):
- **R4 (`harness/run-app.ts` & `harness/extract-equal-load.ts`):** Always captures `app-exit.json`, `app.tail.log`, and `proxy.tail.log` (`results/equal-load-latency.json` generated across `50..1,975` RPS); directly captured `results/diagnostics/emfile-proof/` proving `chirper-netscript-compiled:pre-fable` crashed in `27s` (`ExitCode: 1`, `OOMKilled: false`) with **`Too many open files (os error 24) at ext:deno_http/00_serve.ts:1:18555`**.
- **R1b + R2 (`Dockerfile.compiled*` & `scripts/build-compiled.ts`):** Raised container soft `nofile` (`524,288` on PID 1) + removed `--single-threaded` (`--max-old-space-size=1024`, Sparkplug active). Result: **zero overload crashes (`ExitCode: 0`)**, compiled MySQL `ramp` jumped **`1,041.6 -> 1,122.0` RPS (`p50 232.78 -> 5.70 ms`, peak RAM `-43.7%` `635.9 -> 357.9 MiB`, `2.47×` ok requests, steady RAM `-50.5%` vs source)**, and compiled PG `steady` RAM dropped `-53.8%` (`314.2 -> 145.2 MiB`).
- **R3 (Unquantized PG 18 20m `ramp`):** Proved **`netscript-deno-pg` `1,258.6` RPS** (`3.33 ms` p50) and **`netscript-deno-compiled-pg` `1,042.4` RPS** (`1.92 ms` p50, `299.6 MiB` RAM) beat **`encore-ts-pg` `609.9` RPS** (`1,245 ms` post-knee p50; **`24.5×` lower p99 at `~500 RPS`**).
- **Approved Next Phase (Phase E Enterprise Benchmark):** Building on Fable 5.2's closing verdict below, the owner has approved a follow-up **Phase E 3-stack PostgreSQL Enterprise Benchmark** (with registered hypotheses `H1–H4`) specifically designed to test whether NetScript's contract-first enterprise stack holds its architectural and throughput balance under full end-to-end enterprise battery scope against `encore-ts-pg` and `laravel-rust-pg`.

### Claude Fable 5.2 xhigh Honest Opinion

> NetScript v0.0.10 is a credible contract-first platform, not a fast one. On one vCPU it serves about 1,175 requests per second on MySQL: several times the interpreted monoliths, but 18–28% behind Encore.ts with worse tail latency, and 1.7–2.9× behind the compiled lanes at 18–25× Laravel Rust's memory. Its real advantages are breadth and one source of truth: REST, RPC, OpenAPI 3.1 and a typed SDK from a single contract, working MySQL and Postgres ORM adapters, and built-in quotas, queues and stream authorization. It pays for that with nine times the code of Laravel Rust for two endpoints, the slowest edit-check loop measured, and a scaffold so heavy that Encore beat it on every AI build-cost metric. Its compiled binary dies under connection overload instead of degrading. This benchmark supports choosing NetScript for integrated enterprise surface area. It does not support choosing it for throughput, footprint or agent economy over Encore.

**Fable 5.2 Top-5 Milestone Priorities:**
1. **Fix compiled-binary listener overload exits (`ulimit -n` + graceful degradation)** — *Validated cleanly in Post-Fable Step 2 R1b+R2 (`ExitCode: 0`, `1,122.0` MySQL RPS / `1,042.4` PG RPS, `EMFILE` proof preserved in `results/diagnostics/emfile-proof/`).*
2. **Fix `@netscript/prisma-adapter-mysql@0.0.10` (`allowPublicKeyRetrieval`, `connectionLimit` default, `rowsAsArray` + real `[rows, fields]`).**
3. **Separate Linux HTTP API V8 compilation profiles from Windows service defaults (`256 MB` / `--no-sparkplug` / `--single-threaded`).**
4. **Ship multi-isolate worker pooling (`plugins/workers` Cluster) & trim `wireRpc` hot-path middleware overhead (`RFC 0012`/`0013`).**
5. **Add `--api-only` / `--headless` to `netscript init`, de-couple UI studio tokens from API builds, and reduce `deno check` / MCP wire overhead.**

### Coordinator Honest Opinion

Having built, audited, crashed, fixed, and re-benched NetScript `v0.0.10` across `43` Dockerized k6 runs, `390` cold starts, `3` paired AI builds, and two database engines, my honest engineering verdict sits squarely between raw-runtime realism and platform strategy:

1. **NetScript cannot out-run Rust or Go on raw 1-vCPU loops — and on MySQL it trails Encore.ts on both speed and agent simplicity today.** `rocket` (`3,448.9` RPS), `beego-go` (`2,992.4` RPS), and `laravel-rust` (`1,986.7` RPS) sit in a different physical league at `5–37 MiB` RAM. Against Encore.ts on MySQL, `encore-ts` pushed higher zero-fail saturation (`1,438.8` knee / `1,512.8` tail vs `1,174.7`), beat NetScript on matched `~975` RPS p99 latency (`16.68 ms` vs `123.06 ms`), and finished our 1-run Flash AI trial faster and cheaper (`317s` / `441` SLOC vs `440s` / `956` SLOC). Pretending otherwise would fail engineers who read numbers carefully.
2. **Post-Fable R1b+R2 proved NetScript's Bundle-First AOT runtime IS production-viable once two CLI/container bugs are fixed.** Before Fable 5.2 caught `ulimit -Sn 1024` (`EMFILE`, `os error 24`), `netscript-deno-compiled` looked unstable (`1,041.6` RPS @ `232.78 ms` p50, exiting at `635.9 MiB`). Raising soft `nofile` (`524,288`) and dropping `--single-threaded` (`--max-old-space-size=1024`) completely eliminated crashes (`ExitCode: 0`), kept MySQL within `4.5%` of source (`1,122.0` vs `1,174.7` RPS @ `5.70 ms` p50), cut peak RAM **`-46.6%` (`357.9 vs 670.3 MiB`)**, cut steady RAM **`-50.5%` (`178.1` MySQL / `145.2 MiB` PG)**, shrank images **`-69.5%` (`190.0` / `189.1 MB`, smaller than Encore's `275.3 MB`)**, and halved cold start (`327–362 ms`). NetScript urgently needs first-class Linux container compile profiles and `EMFILE`-safe startup built into `netscript compile`.
3. **PostgreSQL 18 exposed the flip side of Rust-wrapped JS bindings — and NetScript's clearest runtime win.** Whereas Laravel Rust's `0.1.0` starter failed PG 18 seed timestamps out of the box and Encore's idiomatic `for await (db.query)` paid an N-API boundary hop per row (`609.9` post-knee RPS; `270.42 ms` p99 at `~500 RPS`), NetScript's `@prisma/adapter-pg` hit **`1,258.6` RPS** (`1,042.4` compiled at `1.92 ms` p50 / `299.6 MiB` RAM) and **`24.5×` tighter p99 at `~500 RPS` (`11.05` vs `270.42 ms`)** while still giving full Prisma migrations and Zod contracts.
4. **Against Laravel for Rust on AI + Enterprise Readiness, NetScript already earns its keep.** Even with pre-compiled crates on DinD, Laravel Rust (`0.1.4`) burned **`85` turns, `74` shell runs, `19.54M` total logged tokens (`467.8k` uncached+output)**, and a **`173`-line hand-written OpenAPI file** (`562s`). NetScript delivered `OpenAPI 3.1.1`, typed contracts, Prisma 7, static auth, and GCRA throttling cleanly in **`440s`** (`-21.7%` time, `-35.3%` turns, `-46.6%` total tokens) — *despite* lacking `--api-only` (`98,208`-line studio web scaffold coupling).
5. **Bottom Line Roadmap (`v0.0.11` + `packages/bench/`):** NetScript's architectural moat (single contract -> REST + oRPC + OpenAPI + Scalar + SDK + BFF + GCRA quotas + revocable SSE + queues/sagas + Aspire + Fresh/GPUIX) is real, **but its next release must prioritize five surgical engineering fixes over new framework surface**: (1) `netscript compile` Linux container profile (`ulimit -n`, heap-sized, no Windows flags), (2) `@netscript/prisma-adapter-mysql` (`allowPublicKeyRetrieval`, `poolSize` default, native `rowsAsArray`), (3) `netscript init --api-only`, (4) worker-pool scaling + `wireRpc` hot-path profiling, and (5) codifying Fable 5.2's **Phase E 3-stack PostgreSQL Enterprise Benchmark** directly inside `@netscript/bench` so every claim is continuously re-tested at full battery depth.
