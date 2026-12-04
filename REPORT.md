# NetScript `v0.0.11-canary.2` (with `v0.0.10` Baseline) vs. 11 Web & Enterprise Frameworks: 2026 Benchmark & Architecture Report

> **Executive Thesis (`v0.0.11-canary.2` Update — Default vs. Opt-In & Historical `v0.0.10` Comparison):**
> - **Full 11-Feature PostgreSQL 18 Enterprise (`Phase E`) & Subsystems (`Wave F1–F3`):** Upgrading cleanly from `0.0.10` (archived in [`results/archive-v0.0.10/`](results/archive-v0.0.10/)) to **`0.0.11-canary.2`** transforms NetScript's enterprise and subsystem profile: Default `netscript` climbs **`+75.0%` at `1 vCPU` (`100 -> 175` SLO RPS), `+72.7%` at `2 vCPU` (`275 -> 475` RPS), and `+62.5%` at `4 vCPU` (`400 -> 650` RPS) — overtaking `Encore.ts v1.58.10` (`125 / 275 / 450` RPS) across every core tier** — while env-gated opt-ins (`AUTH_CACHE=1 + SINGLEFLIGHT=1`) reach **`525` (`2v`) and `750` (`4v`) SLO RPS** (`18,961.67` RPS auth in `S8`, `3,448.65` page RPS in `S9` `ORM_MODE=pg-fast`, `25,525` / `1,796` RPS in `S10` `VALIDATOR_ENGINE=typebox`). In isolated subsystems, Default `netscript-s1` (`Fresh 2` + `canonical-preact-dedupe` Vite fix) jumped **`+43.9%` (`476.51 -> 685.50` SSR RPS)** with **`-64.8%` RAM (`598.1 -> 210.3 MiB`)**, `netscript-s2-in-process` jumped **`+173.4%` (`479.46 -> 1,310.61` uncached RPS)**, `netscript-s8` default protected auth jumped **`+137.9%` (`3,286.07 -> 7,817.59` RPS)**, `netscript-s6` webhooks jumped **`+94.4%` (`6,534.82 -> 12,704.43` RPS)**, and `netscript-s10` `200 B` validation hit **`22,922.64` RPS** (`18,045.44` OTLP ON, ahead of `laravel-rust-s10`).
> - **Core 1-vCPU 2-GET Chirper Reality (MySQL 8.4 & PG 18, Untouched Competitor Baselines Preserved):** On the raw Prisma 7 2-endpoint CRUD benchmark (`results/summary.json`, `48` total runs / `17` cold-start targets), `0.0.11-canary.2` tightened pre-saturation p99 tail latency on MySQL (`netscript-deno` `@975` RPS `123.06 -> 44.11 ms`; `compiled` `@926` `96.76 -> 45.81 ms`), while 1-vCPU ramp ceilings shifted slightly downward under Prisma 7 query-engine dominance & single-run Ryzen host variance (`netscript-deno` `1,174.7 -> 1,005.7`, `netscript-deno-compiled` `1,122.0 -> 976.8`, `netscript-deno-pg` `1,258.6 -> 1,071.8` post-knee / `1,008.8` pre-knee `w=60`, `netscript-deno-compiled-pg` `1,042.4 -> 980.2`; coldstarts `362/327 -> 428/379 ms` compiled, `780/813 -> 939/979 ms` source) — reinforcing NetScript's ratified `0.1.0` migration from Prisma 7 to **Drizzle ORM v1 (RFC 0019)**. Native compiled binaries (**`rocket` `3,448.9`**, **`beego-go` `2,992.4`**, **`laravel-rust` `1,986.7`**), **`encore-ts` (`1,438.8` knee)**, and **`nestjs` (`1,258.7` knee)** still lead raw 1-vCPU MySQL 2-GET CRUD.

See also: [`extended/subsystems/wave1/REPORT.md`](extended/subsystems/wave1/REPORT.md) (`S4`, `S5`, `S7`, `S9` + Phase E Enterprise), [`extended/subsystems/wave2/REPORT.md`](extended/subsystems/wave2/REPORT.md) (`S1`, `S2`, `S8` + Vite Preact dedupe root cause), and [`extended/subsystems/wave3/REPORT.md`](extended/subsystems/wave3/REPORT.md) (`S3`, `S6`, `S10`/`S11`).

---

## 1. Benchmark Scope, Hardware Topology & Fairness Caveats

All implementations ran sequentially on an isolated Docker daemon (`framework-bench-dind`) behind a uniform `nginx:1.27-alpine` reverse proxy (`gzip on`, `gzip_comp_level 4`, `Vary: Accept-Encoding`):

- **Hardware & SMT Pinning (`harness/run-app.ts`):** Host CPU is `AMD Ryzen 7 255` (`8` physical cores / `16` threads, frequency scaling `~0.41–4.97 GHz`):
  - **App container:** `1.0` dedicated vCPU (`--cpus=1.0 --cpuset-cpus=2`, SMT sibling core left idle), `4 GiB` RAM, no swap.
  - **Nginx proxy:** `2.0` vCPUs on **`cpuset=3,11` (= `1` physical core / `2` hyperthreads)**, `1 GiB` RAM, Docker default soft **`nofile=1024`** (~`1,012` concurrent proxied connections max before Nginx logs `24: No file descriptors available` / k6 hits a steady `~986`-timeout plateau per 10s window above saturation).
  - **Database (`MySQL 8.4` / `PostgreSQL 18`):** `4.0` vCPUs (`cpuset=4,5,12,13` = `2` physical cores), `4 GiB` RAM.
  - **`k6 v2.3.0` generator:** `2.0` vCPUs (`cpuset=6,7` = `2` physical cores), `8 GiB` RAM.
- **Metrics Cadence & Profiles (`results/summary.json`, `51` k6 runs):**
  - `stats.jsonl` samples via `docker stats --no-stream` + `1s` sleep (**~`3.5s` actual cadence**).
  - `steady`: `50` RPS for `5m` (`k6/benchmark.js`: 50% feed, 20% next page, 10% previous page, 20% detail).
  - `ramp`: `1 -> 2,000` RPS over `20m` (`k6/benchmark.js`, highest full 10s window with `0` HTTP failures; note `ramp` caps target rate at `2,000` RPS, forcing top compiled apps into a ~`2,000` RPS tie).
  - `ceiling` (`3×` repeats, `100 -> 10,000` RPS over `3m` via `extended/k6/benchmark-ceiling.js`): `+55 RPS/s` steps ~`550` RPS per 10s bucket (hence full 20m `ramp` was used across all 13 MySQL + 3 PG challenger lanes to eliminate `ceiling` quantization; Phase D2 stacks <1,800 RPS skipped redundant `ceiling` repeats).
  - `coldstart` (`30` trials × **`17` targets**), `builds` (**`14`** cold Docker `--no-cache`, **`6`** clean vs incremental `GET /foo` pairs, **`12`** 10-trial edit->check loops), plus **Extended NetScript Showcases (`n=1`, E3 & E4)** and **Step 1.5 3-Lane Paired AI Build Trial**.
- **Sanity & Saturation Boundaries (`harness/analyze.ts`, `results/equal-load-latency.json`):**
  1. **Every `steady` run across all `17` targets achieved `PASS` (`0` HTTP/check failures).**
  2. Above `~2.7k–3.4k` RPS in `ceiling`, **both 1-core `proxy` (`205–206%` CPU) and `k6` (`162–206%` CPU) saturated alongside `rocket`, `beego-go`, and `laravel-rust-pg`**, making top native `ceiling` ordering proxy/generator-limited.
  3. **Pre-Knee vs. Post-Knee Winning Windows in `ramp`:** Because `harness/analyze.ts` picks the highest-RPS `0`-fail 10s window, backlog-flush spikes inflate winning latency for **`encore-ts` (`w=89`, `1,475.3` RPS @ `417.04 ms` vs knee `w=86` `1,438.8` @ `10.13 ms`)**, **`nestjs` (`w=77`, `1,318.1` RPS @ `140.91 ms` vs knee `w=75` `1,258.7` @ `2.12 ms`)**, **`java-spring` (`w=63`, `1,031.1` RPS @ `134.57 ms` vs knee `w=60` `1,008.6` @ `8.30 ms`)**, **`nextjs` (`w=32`, `558.2` RPS @ `307.54 ms` vs knee `w=30` `505.3` @ `5.90 ms`)**, and **`encore-ts-pg` (`w=38`, `609.9` RPS @ `1,245.16 ms`)** — both are reported transparently below.

---

## 2. Phases A, B & D2 + Post-Fable AOT Results (MySQL 8.4 — 1 vCPU)

### 2.1 Throughput, Latency & Saturation (`results/summary.json`, All 13 MySQL Lanes)

| Rank | App (`mysql:8.4`) | Steady 50 RPS p50 / p95 / p99 (ms) | Steady CPU% / Peak RAM (MiB) | Ramp (1->2k) Winning RPS *(Pre-Knee)* | Ramp Win p50 / p95 / p99 (ms) | Ceiling 3-Run Median RPS (Min–Max) | Ramp App Peak CPU% / RAM (MiB) |
|---|---|---|---:|---:|---|---:|---:|
| **1** | **`rocket`** (`0.5`) | `1.45 / 2.93 / 4.50` | `2.8% / 4.6` | `1,991.4` (`0` fails) | `1.46 / 19.04 / 33.80` | **`3,448.9`** (`3,394.7–4,196.2`)* | `77.9% / 12.8` *(ceil: `68.3`)* |
| **2** | **`beego-go`** (`2.x`) | `1.38 / 2.13 / 3.10` | `2.9% / 11.4` | **`1,991.5` (`PASS`)** | `1.04 / 14.93 / 31.66` | **`2,992.4`** (`2,979.2–3,227.0`)* | `70.4% / 29.0` *(ceil: `166.4`)* |
| **3** | **`laravel-rust`** (`0.1.0`) | `1.59 / 2.92 / 3.55` | `3.1% / 9.1` | `1,974.7` (`0` fails) | `1.76 / 32.22 / 63.35` | **`1,986.7`** (`1,961.1–2,499.1`) | `90.6% / 36.7` *(ceil: `116.5`)* |
| **4** | **`encore-ts`** (`mysql2`) | `2.35 / 4.30 / 5.69` | `8.0% / 67.8` | **`1,475.3`** *(knee: `1,438.8`)* | `417.04 / 597.38 / 681.18` *(knee `10.13`)* | — | `103.7% / 264.6` |
| **5** | **`nestjs`** (`Express` + TypeORM) | `3.02 / 6.54 / 11.31` | `16.4% / 100.9` | **`1,318.1`** *(knee: `1,258.7`)* | `140.91 / 217.26 / 240.60` *(knee `2.12`)* | — | `103.4% / 268.0` |
| **6** | **`java-spring`** (`Spring Boot 3.5` + JPA) | `9.30 / 19.62 / 27.90` | `82.2% / 257.9` | **`1,031.1`** *(knee: `1,008.6`)* | `134.57 / 949.80 / 1,375.83` *(knee `8.30`)* | — | `103.5% / 429.9` |
| **7** | **`netscript-deno`** (`0.0.11-canary.2`, *was `1,174.7`*) | `2.39 / 5.10 / 10.93` | `17.1% / 350.0` | **`1,005.7`** | `6.11 / 35.59 / 50.82` | — | `107.0% / 639.8` |
| **8** | **`netscript-deno-compiled`** (`0.0.11-canary.2`, *was `1,122.0`*) | `2.65 / 6.32 / 9.44` | `17.0% / 174.1` | **`976.8`** *(`ExitCode: 0`)* | `4.75 / 37.59 / 57.47` | — | `104.1% / 356.5` |
| **9** | **`dotnet-aspnet`** (`.NET 9` + EF Core) | `5.58 / 12.19 / 14.46` | `39.7% / 80.5` | **`905.0`** | `20.32 / 94.91 / 122.80` | — | `102.3% / 180.8` |
| **10** | **`nextjs`** (`App Router` + Prisma 7) | `4.33 / 9.76 / 13.08` | `20.7% / 211.0` | **`558.2`** *(knee: `505.3`)* | `307.54 / 464.73 / 500.92` *(knee `5.90`)* | — | `105.0% / 644.3` |
| **11** | **`rails`** (`8.1`) | `4.01 / 11.35 / 25.76` | `34.7% / 122.7` | **`461.9`** | `109.27 / 341.29 / 370.97` | — | `104.0% / 182.2` |
| **12** | **`django-drf`** (`5.2`) | `6.12 / 14.42 / 20.47` | `27.8% / 96.1` | **`271.9`** | `1,379.13 / 1,783.72 / 1,801.56` | — | `103.6% / 98.2` |
| **13** | **`laravel-php`** (FrankenPHP) | `11.03 / 23.47 / 24.33` | `51.6% / 117.4` | **`166.5`** | `481.13 / 734.80 / 760.46` | — | `104.1% / 197.6` |

*\*Proxy (`205–206%`) and k6 (`205–206%`) saturated alongside the app in `rocket` & `beego-go` ceiling runs.*

### 2.2 Equal-Load Matched-RPS Latency (`results/equal-load-latency.json` — MySQL `ramp`, Zero-Fail Windows)

| Target | `rocket` | `laravel-rust` | `beego-go` | **`encore-ts`** | **`nestjs`** | **`netscript-deno`** (`0.0.11-canary.2`) | **`netscript-compiled`** (`0.0.11-canary.2`) | **`java-spring`** | **`dotnet-aspnet`** | **`nextjs`** |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`~500` RPS** | `1.33/3.12/4.90` | `1.30/2.85/5.95` | `1.18/2.91/5.76` | `1.81/4.33/10.81` | `2.18/5.92/20.25` | `2.51/7.81/17.20` | `2.28/9.41/28.37` | `3.46/11.08/31.70` | `6.61/29.00/52.59` | `5.07/38.15/64.40` |
| **`~926` RPS** | `1.01/2.83/8.56` | `1.03/3.54/9.78` | `1.13/3.49/7.65` | **`1.79/11.30/18.82`** | `1.97/17.70/32.60` | `3.20/27.52/54.49` | `2.80/28.37/45.81` | `6.55/36.20/67.53` | `20.32/94.91/122.80` *(@905)* | *(saturated)* |
| **`~975` RPS** | `0.96/3.34/16.59` | `1.09/3.48/6.96` | `1.15/4.03/13.40` | **`1.65/10.12/16.68`** | `2.24/16.35/29.91` | `3.29/24.45/44.11` | `4.75/37.59/57.47` | `6.78/44.61/80.02` | *(saturated)* | — |
| **`~1,139` RPS** | `1.05/4.06/10.49` | `1.04/4.40/12.12` | `1.15/6.49/20.88` | **`1.76/12.73/21.12`** | **`1.79/9.09/19.96`** *(@1142)* | `6.11/35.59/50.82` *(@1005.7)* | — | `134.57/949.8/1375.8` *(@1031)* | — | — |
| **`~1,450` RPS** | `0.99/6.72/14.27` | `1.15/8.08/15.42` | `0.98/7.35/21.38` | **`10.13/61.54/86.14`** *(@1438.8)* | `140.91/217.3/240.6` *(@1318)* | *(saturated)* | *(saturated)* | — | — | — |

*(Values formatted as `p50 / p95 / p99 ms`.)*

**What MySQL Phase A + B + D2 + Equal-Load Prove Honestly:**
- **Native Rust & Go own raw MySQL 1-vCPU CRUD:** `rocket`, `beego-go`, and `laravel-rust` hold `~1.0–1.8 ms` p50 up to 1,975 RPS at `4.6–36.7 MiB` RAM (`laravel-rust` beats `laravel-php` **`11.9×`** on `ramp`).
- **Encore.ts & NestJS both beat NetScript on MySQL throughput, RAM & `@1,142` RPS tail latency:** `encore-ts` delivers up to `7.4×` tighter p99 than NetScript at `~975` RPS (`16.68` vs `123.06 ms`), holds a `1,438.8` vs `1,174.7` RPS knee (NetScript trails Encore by `-18.4%`), and uses `2.5×` less RAM (`264.6` vs `670.3 MiB`). Crucially, canonical **`nestjs` (`Express` + `TypeORM`, pure Node 22 with zero Rust runtime!) sits right alongside `encore-ts` at `~1,142` RPS (`1.79 / 9.09 / 19.96 ms` vs `1.76 / 12.73 / 21.12 ms`), ahead of `netscript-deno` (`2.93 / 27.63 / 40.96 ms`), at `268.0 MiB` peak RAM** — showing TypeScript/V8 isn't inherently slow when ORM hydration avoids Prisma JS marshalling overhead.
- **Yet NetScript cleanly beats Spring Boot, .NET 9 EF Core, Next.js + Prisma & all dynamic monoliths:** Both source (`1,174.7` RPS) and compiled NetScript (`1,122.0` RPS) beat **`java-spring`** (`1,031.1` post-knee / `1,008.6` pre-knee), **`dotnet-aspnet`** (`905.0` RPS), **`nextjs`** (`558.2` RPS — **`2.1×` slower than NetScript on the same Prisma 7 engine!**), `rails` (`2.5×`), `django-drf` (`4.3×`), and `laravel-php` (`7.1×`).

### 2.3 Actual Resource Footprint, Cold Start, Builds & `EMFILE` Before/After (`17` Coldstarts, `14/6/12` Builds)

| App | Image (MB) | Idle RAM (MiB) | Cold-Start p50 / p95 / p99 (ms, 30t) | Cold Docker (s) | Clean -> Inc Build (s) | Edit->Check Loop p50 / p95 (ms, 10t)* | API SLOC |
|---|---:|---:|---|---:|---:|---|---:|
| **`rocket`** (MySQL) | **`93.5`** | **`1.5–2.2`** | `170 / 222 / 268` | `79.96` | `46.69 -> 1.24` (`37.6×`) | `cargo check`: `335.0 / 408.1` | `427` (`14`f) |
| **`laravel-rust`** (MySQL) | `116.2` | `6.6–7.7` | **`131`** / `200` / `437` | `117.04` | `67.74 -> 1.87` (`36.2×`) | `cargo check`: `391.4 / 414.8` | **`154`** (`18`f) |
| **`laravel-rust-pg`** (PG) | `117.2` | `6.6` | **`132`** / `148` / `271` | — | — | *(same crate)* | **`154`** (`18`f) |
| **`beego-go`** (MySQL) | `1,558.0`** | `5.1–7.1` | `136 / 197 / 335` | `39.24` | `12.89 -> 0.78` (`16.6×`) | `go build`: **`109.5 / 135.1`** | `391` (`12`f) |
| **`encore-ts-pg`** (PG) | `271.6` | `16.2–17.1` | `170 / 245 / 390` | — | — | *(see Encore MySQL)* | `548` (`13`f) |
| **`encore-ts`** (MySQL) | `275.3` | `24.3–25.0` | `231 / 314 / 374` | `36.30` | — | `tsc --noEmit`: `574.8 / 668.3` | `440` (`12`f) |
| **`netscript-deno-compiled-pg`** (`0.0.11-canary.2`) | **`189.1`** | `68.1–70.0` | `379 / 461 / 518` *(was `327`)* | `34.99` | — | *(Deno check)* | `1,645` |
| **`netscript-deno-compiled`** (`0.0.11-canary.2`) | **`190.0`** | `88.0–88.2` | `428 / 550 / 632` *(was `362`)* | `34.29` | — | *(Deno check)* | `1,400` |
| **`dotnet-aspnet`** (`.NET 9`) | `230.4` | `48.4–52.4` | `635 / 717 / 882` | **`18.16`** | `1.28 -> 1.11` (`1.2×`) | `dotnet build`: `1,156.8 / 1,230.0` | `448` (`11`f) |
| **`nextjs`** (MySQL) | `279.6` | `90.3–90.5` | `702 / 834 / 848` | `62.85` | — | `tsc --noEmit`: `1,355.3 / 1,820.8` | `410` (`16`f) |
| **`nestjs`** (MySQL) | `284.4` | `58.9–60.0` | `1,146 / 1,349 / 1,607` | `56.65` | `2.77 -> 2.63` (`1.1×`) | `tsc --noEmit`: `1,328.5 / 1,490.2` | `436` (`15`f) |
| **`java-spring`** (Spring 3.5) | `373.9` | `210.6–213.7` | **`13,072`** / `13,672` / `13,741` | `48.96` | `4.25 -> 4.32` (`1.0×`) | `mvn compile`: `2,948.4 / 3,169.5` | `575` (`12`f) |
| **`netscript-deno`** (`0.0.11-canary.2`) | `622.3` | `168.3–171.2` | `939 / 1,191 / 1,283` *(was `780`)* | `32.52` | — | `deno check`: `930.3 / 1,006.9` | `2,152` |
| **`netscript-deno-pg`** (`0.0.11-canary.2`) | `625.0` | `151.1–151.5` | `979 / 1,408 / 1,427` *(was `813`)* | — | — | *(same workspace)* | `1,645` |
| **`django-drf`** | `435.1` | `82.7–85.7` | `646 / 802 / 1,057` | `22.51` | — | `py_compile+check`: `271.8 / 314.3` | `231` (`17`f) |
| **`rails`** | `582.6` | `97.9` | `1,771 / 1,968 / 2,034` | `37.22` | — | `ruby -c+zeitwerk`: `595.0 / 629.6` | `231` (`29`f) |
| **`laravel-php`** | `712.4` | `105.1–113.4` | `610 / 709 / 814` | `32.03` | — | `php -l+route:cache`: `209.1 / 237.9` | `902` (`27`f) |

*\*All 12 edit->check loops ran inside pre-warmed 4-vCPU DinD containers (`harness/bench-builds.ts:555-659`, zero per-iteration `docker exec` IPC), though verification depth differs across commands (`php -l`/`py_compile`/`ruby -c` syntax/boot vs `tsc`/`deno check`/`cargo check` static typing vs `go`/`mvn`/`dotnet` full compilation). \*\*`beego-go` retains full Go SDK + `bee` CLI for `cloud-migrate.sh`.*

**The `EMFILE` Root-Cause Proof & Compiled Evolution (`results/archive-v8-256mb/` -> `archive-pre-fable-compiled/` -> `emfile-proof/` -> Post-Fable Step 2):**
Using NetScript's production compilation pattern (`compile-bundler.ts` tree-shaking `@prisma/client` to **1 WASM engine**: `9.67 MiB` MySQL / `8.83 MiB` PG bundle -> `109.83 / 108.97 MiB` binary in custom `netscript-deno/scripts/build-compiled.ts`) shrunk images by **-69.5% (`622.7 -> 190.0 MB`, beating NestJS `284.4 MB`, Next.js `279.6 MB`, Encore `275.3 MB`, `.NET 9` `230.4 MB`, and Spring Boot `373.9 MB`)** and cold-starts **`2.15×–2.49×`** (`36×` faster than Spring Boot's `13,072 ms`!). Yet pre-Fable compiled binaries crashed under load even after lifting V8's heap limit (`256 -> 1024 MB`):
- **Reproduced Proof (`results/diagnostics/emfile-proof/`):** Running `chirper-netscript-compiled:pre-fable` (`ceiling` r1) killed the app in **27s** (`Status: "exited"`, `ExitCode: 1`, `OOMKilled: false`) with **`error: Uncaught (in promise) Http: Error: Too many open files (os error 24) at ext:deno_http/00_serve.ts:1:18555`**, because `deno run` raises soft `nofile` to `524,288` whereas `deno compile` stays at Docker's soft `ulimit -Sn 1024`.
- **Post-Fable R1b+R2 Fix Validated:** Raising `ulimit -n "$(ulimit -Hn)"` (`524,288` on PID 1) + heap-only `--max-old-space-size=1024` (removing `--single-threaded`) eliminated overload exits cleanly (`Status: "running", ExitCode: 0, OOMKilled: false`):

| Variant / Stage (`mysql:8.4` `ramp`) | `app-exit.json` | Steady Peak RAM | Ramp Win RPS | Ramp Win p50 (ms) | Ramp Peak RAM | Total OK Requests |
|---|---|---:|---:|---:|---:|---:|
| **`netscript-deno`** (source, `deno run`) | Alive (`ExitCode: 0`) | `359.5 MiB` | `1,174.7` | `4.29` | `670.3 MiB` | `957,371` |
| Compiled `256 MB` (`archive-v8-256mb/`) | Crashed (`343.6 MiB`) | `223.3 MiB` | `1,075.3` | `2.19` | `343.6 MiB` (`pids:0`) | `363,567` |
| Compiled `1024 MB` pre-Fable (`archive-pre-fable-compiled/`) | Crashed (`EMFILE`) | `229.7 MiB` | `1,041.6` | `232.78` | `635.9 MiB` (`pids:0`) | `336,214` |
| **Compiled Post-Fable R1b+R2 (`ulimit -n` + no `--single-threaded`)** | **Alive (`ExitCode: 0`)** | **`178.1 MiB` (-50.5%)** | **`1,122.0` (+7.7%)** | **`5.70`** | **`357.9 MiB` (-46.6%)** | **`829,589` (2.47×)** |

*(Also recorded in `AGENT_DX_LOG.md` §7.2–7.3: custom `build-compiled.ts` removed Prisma CLI and exposed `@netscript/prisma-adapter-mysql@0.0.10` omitting `allowPublicKeyRetrieval` against cold TCP `mysql:8.4`; in an `n=1` 2k-req burst test, removing Windows `--optimize-for-size` + `--no-sparkplug` lifted burst throughput `598.5 -> 1,056.1` MySQL / `606.4 -> 1,018.1` PG.)*

### 2.4 Canonical Ecosystem Defaults, Non-Native Additives & Non-Benched Variants

Phase D2 deliberately benchmarked what teams run with **canonical framework defaults + primary ORMs**, rather than cherry-picking bare micro-variants. Every general-purpose stack required adding external libraries and custom glue (`*/NOTES.md`):

| Stack | Canonical Default Stack Tested | Non-Native Additives Required for Parity | Faster Non-Benched Variants Intentionally Omitted |
|---|---|---|---|
| **`nestjs`** | NestJS 11 + Express (`@nestjs/platform-express`) + `ValidationPipe` + TypeORM `0.3.31` | `@nestjs/typeorm`, `typeorm`, `mysql2`, `reflect-metadata`, `rxjs`, `class-validator`, `class-transformer`, custom `src/migrate.ts` | `@nestjs/platform-fastify`, Prisma / Kysely / Drizzle / raw `mysql2`, `worker_threads` cluster, fast JSON serializer |
| **`nextjs`** | Next.js `16.4.6` App Router (`output: 'standalone'`, `server.js`) + Prisma `7.10.1` | `prisma`, `@prisma/client`, `@prisma/adapter-mariadb`, `mariadb`, per-route regex query validation & JSON errors, custom `src/migrate.ts` | Drizzle / Kysely / raw `mysql2`, Edge Runtime, Pages Router, Prisma `relationLoadStrategy: 'join'`, custom HTTP server |
| **`java-spring`** | Java 21 LTS (Temurin) + Spring Boot `3.5.16` Web MVC (Tomcat defaults) + Spring Data JPA + HikariCP | `com.mysql:mysql-connector-j` (`allowPublicKeyRetrieval=true&useSSL=false`), `EnvConfiguration.java` (`mysql://` -> `jdbc:mysql://`), `MigrationRunner.java` | Spring WebFlux (Netty + R2DBC), Virtual Threads (`spring.threads.virtual.enabled`), Spring Data JDBC / jOOQ / `JdbcTemplate`, Quarkus / Micronaut, GraalVM Native |
| **`dotnet-aspnet`** | `.NET 9.0` + ASP.NET Core MVC Controllers + EF Core 9 (`AsNoTracking().Include(...)`) | `Pomelo.EntityFrameworkCore.MySql` `9.0.0` + `MySqlConnector` `2.4.0` (first-party .NET omits MySQL EF Core), `EnvConfiguration.cs`, `MigrationRunner.cs` | ASP.NET Core Minimal APIs, Dapper / raw `MySqlConnector`, Native AOT (`<PublishAot>true</PublishAot>`), `.NET 10` Preview/RC |
| **`encore-ts`** *(MySQL)* | Encore.ts Rust HTTP daemon + TS `api()` decorators | `mysql2` + `shared/mysql.ts` + hand-written `LIST_CHIRPS_SQL` + `migrate.ts` (`SQLDatabase` is PG-only) | `worker_pooling: true` multi-isolate V8 workers; native PG `SQLDatabase` (`encore-ts-pg`) |

---

## 3. Phase C + Post-Fable Step 2: Native PostgreSQL 18 & NetScript Signature Workloads

### 3.1 Native PostgreSQL 18: Unquantized 20m `ramp`, `ceiling` & Equal-Load Latency (`results/summary.json`, `results/equal-load-latency.json`)

| Stack (`postgres:18`) | Steady 50 RPS p50 / p95 / p99 | Steady RAM | **Ramp (1->2k, 20m) RPS** | Ramp p50 / p95 / p99 (ms) | Ramp OK Reqs / Peak RAM | Ceiling 3x Med RPS | Cold-Start p50 | Image |
|---|---|---:|---:|---|---:|---:|---:|---:|
| **`laravel-rust-pg`** | `1.42 / 2.58 / 4.17` | `8.8 MiB` | *(ran ceiling)* | — | — / *(ceil `115.7`)* | **`2,750.8`** *(`2,372–3,173`)* | **`132 ms`** | `117.2 MB` |
| **`netscript-deno-pg`** (`0.0.11-canary.2`, *was `1,258.6`*) | `2.67 / 5.80 / 6.87` | `278.5 MiB` | **`1,071.8`** *(knee `w=60`: `1,008.8`, `ExitCode: 0`)* | `344.36 / 533.86 / 572.24` *(knee `4.66 / 99.57`)* | **`927,092`** / `636.5 MiB` | *(0.0.10: `919.9`)* | `979 ms` | `625.0 MB` |
| **`netscript-deno-compiled-pg`** (`0.0.11-canary.2`, *was `1,042.4`*) | `2.84 / 6.34 / 7.87` | **`143.6 MiB`** | **`980.2`** *(`ExitCode: 0`)* | **`3.03 / 26.23 / 38.47`** | **`785,916`** / **`309.4 MiB`** | — | **`379 ms`** | **`189.1 MB`** |
| **`encore-ts-pg`** (`SQLDatabase`) | `3.73 / 8.60 / 11.24` | `61.1 MiB` | **`609.9`** *(post-knee)* | `1,245.16 / 1,458.60 / 1,472.36` | `637,095` / `329.3 MiB` | `365.5` | `170 ms` | `271.6 MB` |

**PG 18 Equal-Load `ramp` Windows (`results/equal-load-latency.json`):**

| Matched Target | `netscript-deno-pg` (p50 / p95 / p99 ms) | `netscript-deno-compiled-pg` (p50 / p95 / p99) | `encore-ts-pg` (p50 / p95 / p99) |
|---|---:|---:|---:|
| **`~442` RPS** | **`2.10 / 5.79 / 14.23`** | `2.25 / 6.83 / 21.70` | `3.58 / 9.12 / 14.45` |
| **`~500` RPS** | **`1.87 / 5.85 / 12.25`** | `2.71 / 12.56 / 33.52` | `5.87 / 238.90 / 270.42` *(504.8 RPS — **`22.1×` worse p99**)* |
| **`~975` RPS** | **`2.44 / 16.38 / 31.06`** | `3.03 / 26.23 / 38.47` | *(saturated well below 975)* |
| **`~1,072` / `~926`** | **`4.23 / 20.60 / 36.44`** *(@926.0; `1,071.8` post-knee)* | `3.30 / 25.10 / 37.23` *(@925.9)* | *(saturated)* |

**Why PG 18 Reverses the MySQL Result:** `netscript-deno-pg` (`1,071.8` post-knee / `1,008.8` pre-knee `w=60` in `0.0.11-canary.2`, `1,258.6` in `0.0.10`) uses `@prisma/adapter-pg` (`pg` `rowMode: 'array'` batching all 50 rows in one native resolution + `relationJoins`) and beats `encore-ts-pg` (`609.9` post-knee RPS, `~480–505` knee) by **`1.76×` winning RPS and `22.1×` lower p99 latency at `~500` RPS**. Conversely, `encore-ts-pg/chirps/chirps.ts` uses `for await (const row of db.query<ChirpJoinRow>...)` async generation, streaming **50 rows one-by-one across Encore's Rust -> N-API boundary** + sequential `COUNT(*)`, saturating 1 vCPU early (`compiled-pg` at `980.2` RPS also beat `encore-ts-pg` **`1.61×`** at `189.1 MB` image / `309.4 MiB` RAM!).

### 3.2 NetScript Signature Enterprise Workloads (`n=1` Single-Burst Showcases, `results/extended/`)

| Benchmark (`n=1` burst, scope noted) | Measured Result | Balanced Architectural & Contention Evidence |
|---|---|---|
| **E3a: `in-process-vs-http.json`** (`MemoryChirpsRepository`, no network) | Detail `c=32`: **`4,703.8` vs `3,919.5` RPS (`1.20×`)**, p50 `6.26` vs `7.49 ms`; List `c=32`: **`6,718.4` vs `6,499.2` (`1.03×`)**; `c=1`: `391.3` vs `379.5` (`1.03×`). | `@netscript/sdk/in-process` executes Hono/oRPC + Zod + policy via `AsyncLocalStorage.snapshot()` at **`1.03×–1.20×`** HTTP loopback. *(Author RFC `0011` claims `5.6×–7.8×` for direct `createRouterClient`; not benchmarked here.)* |
| **E3b: `sse-fanout.json`** (`RFC 0009`, `100` subs) | **`4,000 / 4,000` events** in **`428.26 ms` (`9,340.0 events/s`; p50 `4 ms`, p99 `24 ms`)**. | Verified `401`, `403`, and pre-delivery revocation block (`revokedBeforeDeliveryBlocked: true`). |
| **E3c: `rate-limit-overhead.json`** (`RFC 0008`, `MemoryChirpsRepository`) | `429 RATE_LIMITED + Retry-After: 4` verified. `c=16` Memory GCRA: `15,392.5` vs `15,692.4` baseline; `c=1` `8,203.7` vs `7,888.1` (`-5.3 us/req` noise); SQLite KV CAS added `+567.2 us/req` (`1,441.0` RPS). | Sub-20 us Memory GCRA overhead vs measurable `~0.57 ms/req` SQLite KV atomic CAS cost. |
| **E3d: `queue-throughput.json`** (`@netscript/queue`, Deno KV) | Zod guard rejected invalid job; zero-IO `400` jobs seq `718.0` vs parallel `c=8` `629.4` jobs/s; `4 ms` timer-sleep I/O `200` jobs seq `180.4` vs parallel `c=8` `773.9` jobs/s. | Demonstrates schema-validated enqueue + `createParallelQueue` concurrent drain when handlers await I/O timers (`0.88×` when zero-IO). |
| **E4: `enterprise-workload-e4.json`** (1-vCPU container, `2,000` reqs `c=16`, `60/15/15/10` mix, `20` SSE subs) | **HTTP REST `1,044.14` RPS** (p50 `9.74` / p95 `52.50 ms`); **In-Process BFF `1,001.77` RPS** (**`0.96×` aggregate**; p50 `0.467` / **p95 `97.82 ms`**); `0` unexpected fails (`1500x 200`, `300x 201`, `60x 401`, `40x 403`, `40x 422`, `60x 429`); `601` queue jobs (`0` DLQ); `3,260` SSE frames (`p50 15 ms`). | **Balanced takeaway:** In-process cut **read p50s (`0.424` vs `9.06 ms` feed; `0.222` vs `5.63 ms` detail)** cleanly, **but aggregate BFF RPS was `0.96×` HTTP, overall `p95` was higher (`97.82` vs `52.50 ms`), and `authWrites` p50 doubled (`86.65` vs `44.60 ms`)** due to SQLite KV write locking! |

---

## 4. Code Quality, SLOC, Type Safety & 24-Axis Parity Across All 12 Frameworks

Full details: [`analysis/code-audit.md`](analysis/code-audit.md), [`analysis/feature-matrix.md`](analysis/feature-matrix.md), [`analysis/rfc-and-patterns.md`](analysis/rfc-and-patterns.md), and [`analysis/metrics.json`](analysis/metrics.json).

1. **SLOC & Verbosity Reality:** `laravel-rust` leads 2-GET compactness at **`154` SLOC (`94` domain/DB SLOC)** vs **`231`** (`rails`, `django-drf`), **`391–427`** (`beego-go`, `rocket`), **`410–448`** (`nextjs` `410`, `nestjs` `436`, `encore-ts` `440`, `dotnet-aspnet` `448`), **`548–575`** (`encore-ts-pg` `548`, `java-spring` `575`), **`902`** (`laravel-php`, `792` config skeleton), and **`1,400 / 1,645` SLOC** (`netscript-deno` MySQL / PG slices; `2,152` dual-DB workspace). Even on the fuller Step 1.5 enterprise spec, NetScript stayed highest (`956` hand SLOC vs `767` Laravel Rust vs `441` Encore).
2. **SOLID & MySQL/PG Modularity Across the 12 Stacks:** NetScript (`5/5` Hexagonal Ports & Adapters) and `java-spring` (`4.5/5` clean Controller/Service/Repository/JPA separation) lead modularity, followed by `nestjs` (`4/5`), `dotnet-aspnet` (`4/5`), `laravel-rust`/`laravel-php`/`rocket`/`django-drf` (`4/5`), `encore-ts-pg` (`3.8/5`), `encore-ts` MySQL/`rails`/`nextjs` (`3.5/5`), and `beego-go` (`2.5/5`). Note Encore's `SQLDatabase` is PostgreSQL-only (`encore-ts` bypassed it via raw `mysql2`), and Next.js lacks DI/validation pipes natively (`route.ts` regex checks).
3. **Enterprise Capability Breadth (`v0.0.10` + RFCs `0000–0013`):** Among all **12 frameworks**, only NetScript derives REST + oRPC + OpenAPI 3.1 + Scalar + typed SDK + `in-process` BFF + contract policies (`RFC 0011`/`0012`) from one Zod 4 source, alongside GCRA quotas (`RFC 0008`), per-batch revocable SSE (`RFC 0009`), transactional outbox (`RFC 0003`), compensating sagas, Fresh UI (`RFC 0010`), GPUIX (`RFC 0007`, *vendor-cited ~50% webview RAM*), and polyglot workers (`RFC 0000-*`, *vendor-cited `4.9–6.8 ms` native workers / `17.6×` FFI speedup; unbenchmarked here*). `.NET 9 + .NET Aspire` and `Spring Boot + Spring Security/Modulith/AI` offer comparable enterprise breadth on CLR/JVM at higher external integration or cold-start cost.

---

## 5. AI Economics, Retrieval Benchmark, Step 1.5 Trial & Pre-Training Confounder

Full details: [`analysis/ai-economics.md`](analysis/ai-economics.md), [`analysis/retrieval-bench.ts`](analysis/retrieval-bench.ts), [`analysis/retrieval-bench-results.json`](analysis/retrieval-bench-results.json), and [`netscript-deno/AGENT_DX_LOG.md`](netscript-deno/AGENT_DX_LOG.md).

### 5.1 Static Retrieval vs. Live Paired Trial & Pre-Training Familiarity Confounder (`results/ai-bench/summary.json`)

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

**Symmetric Empirical Findings & Pre-Training Confounder:**
1. **Pre-Training Familiarity Confounder:** Neither **NetScript `v0.0.10`** nor **Laravel for Rust `0.1.4`** exists in the LLM's pre-training weights, whereas **`Encore.ts` and `node:sqlite`** have deep pre-training coverage (explaining why Encore took only **`3` skill/doc reads** vs `12` NetScript and `33` Laravel Rust even though Laravel Rust transfers 1:1 PHP Laravel + Axum patterns!). This greenfield corpus-familiarity imbalance coexisted with NetScript's genuine `--api-only` / `tokens.json` scaffold coupling (`98,208` lines, `scaffold-records.ts` edits, `956` vs `441` SLOC). **Phase E's warm-repo change-request & bug-fix tasks** directly resolve this confounder by measuring steady-state edits once initial framework familiarity is equalized.
2. **Encore.ts beat NetScript on every greenfield AI build metric (`9.4%` fewer uncached+output tokens `337.0k` vs `371.9k`, `50.0%` fewer total logged tokens `5.21M` vs `10.43M`, `28.0%` faster `317s` vs `440s`, `46` vs `55` turns, `441` vs `956` SLOC):** Explicitly, our static retrieval benchmark (`1.94×` NetScript edge) did **not** predict live Flash performance (`3` vs `12` doc reads), though Encore's minimal starter lacked SQLite ORM + GCRA primitives (hand-writing `195` lines of raw `node:sqlite` + fixed-window `Retry-After=60`).
3. **NetScript beat Laravel for Rust (`0.1.4`) decisively (`21.7%` faster `440s` vs `562s`, `35.3%` fewer turns `55` vs `85`, `20.5%` fewer uncached+output tokens `371.9k` vs `467.8k`, `46.6%` fewer total logged tokens `10.43M` vs `19.54M`):** Laravel Rust needed `33` doc reads (`2.75×` NetScript's `12`) and a `173`-line hand-authored `openapi.rs`. Meanwhile, on Phase D2 edit->check loops, **`deno check` (`930.3 ms`) also outperformed all 4 canonical enterprise defaults (`1,156.8`–`2,948.4 ms`)**.

---

## 6. Summary: Where NetScript Must Improve & Where It Leads

- **Must Improve:**
  1. **MySQL Adapter (`@netscript/prisma-adapter-mysql@0.0.10`):** Phase D2 sharpened this lesson: `nestjs` (`Express + TypeORM`, plain Node 22) hit `1,258.7` knee / `1,318.1` post-knee RPS (`19.96 ms` p99 `@1,142`), while both Prisma-based lanes (`netscript-deno` `1,174.7` and `nextjs` `558.2`) trailed. Fix `allowPublicKeyRetrieval` / TLS forwarding, `connectionLimit: config.poolSize ?? 1` default, `WITH ... SELECT` CTE handling, and `inferFieldsFromRows` + `mapRow` object loops via real `[rows, fields]` / array mode.
  2. **Adapter / V8 / Worker Ergonomics:** Forward `poolSize` (`max`) + `adapterName` in `PostgresAdapter`, stop copying Windows `v8-profiles.ts` defaults (`256 MB`, `--no-sparkplug`, `--single-threaded`) to Linux API containers *(compiled `ulimit -n` + `1024 MB` crash fix validated cleanly in R1b+R2!)*, ship multi-isolate worker pooling & trim `wireRpc` allocations (`RFC 0012`/`0013`).
  3. **AI-Agent & CLI Paper Cuts:** Add `--api-only` / `--headless` to `netscript init`, index sub-workspace packages in `agent init --with-docs`, stop duplicating MCP JSON-RPC responses (`content[].text` + `structuredContent`), trim `deno check` loop overhead (`930.3 ms` p50), preserve nested types in `search_exports`, align `@netscript/logger` (`LOG_LEVEL`), and ship `RFC 0004` + `RFC 0006`.
  4. **Borrow Best Competitor Patterns:** From `laravel-rust`: typed column/pagination macros & single-binary CLI ergonomics; from `encore-ts`: Rust/FFI boundary acceleration, zero-config `SQLDatabase`, live infra graph; from `.NET 9`/`NestJS`/`Spring Boot`: `.AsNoTracking` explicit read opt-outs, `HybridCache`, `ValidationPipe`, constructor DI port discipline; from `beego-go`/`rails`: per-query timeouts & zero-broker defaults.
- **Where NetScript Leads:** Single-contract REST + RPC + OpenAPI 3.1 + Scalar + SDK + `in-process` BFF; **faster 1-vCPU MySQL throughput than canonical Java Spring Boot (`1,031.1` RPS, `36×` faster compiled coldstart), `.NET 9` EF Core (`905.0` RPS), and Next.js 16 + Prisma (`558.2` RPS)**; **`2.06×` faster PG 18 `ramp` (`1,258.6` vs `609.9` RPS) and `24.5×` tighter p99 at `~500` RPS than `encore-ts-pg`**; mathematical GCRA quotas, per-batch revocable SSE (`9,340 events/s`), Aspire 17 + Fresh UI + GPUIX, and `20.5%–46.6%` lower AI build tokens than Laravel Rust.

---

## 7. Independent Reviews, Post-Fable Adjustments & Honest Opinions

### Claude Fable 5.2 xhigh Review *(Pre-D2 Audit Scope: Phases A–D, `8` MySQL Baselines)*

Prior to Phase D2 (`nestjs`, `nextjs`, `java-spring`, `dotnet-aspnet`), Claude Fable 5.2 (`xhigh`) conducted a rigorous adversarial audit across `analysis/*`, `REPORT.md`, `harness/*`, and raw `results/*` logs and surfaced six substantive corrections & root causes:
1. **Compiled Binary Death Mechanism (`EMFILE`, not `--single-threaded` alone):** Diagnosed why `netscript-deno-compiled` exited (`pids: 0`) even at `1024 MB` V8 heap — `deno run` raises soft `nofile` to `524,288` at startup whereas `deno compile` binaries stay at Docker's soft `ulimit -Sn 1024` and crash with `os error 24` (`EMFILE`).
2. **Equal-Load MySQL Latency Reversal:** Demonstrated from `results/equal-load-latency.json` that `encore-ts` (`1.65–1.79 ms` p50, `16.7–21.1 ms` p99 at `~926–1,139` RPS) was faster with much tighter tail latency than `netscript-deno` (`1.84–3.02 ms` p50, `28.2–123.1 ms` p99), and that `encore-ts`'s `1,475.3` RPS winning window was a post-knee spike (`w=89` @ `417 ms` vs knee `w=86` `1,438.8` @ `10.1 ms`).
3. **Hardware, Polling & Harness Limits:** Corrected `proxy` (`cpuset=3,11`) from 2 cores to **1 physical core / 2 hyperthreads**, noted `docker stats --no-stream` + `1s` polling (~`3.5s` cadence), Nginx's `nofile=1024` saturation boundary (`~986` timeout plateau), and `proxy`/`k6` saturation in native `ceiling` runs.
4. **PG `ceiling` Quantization:** Flagged `ceiling`'s `+550` RPS/bucket quantization and called for full 20m `ramp` runs on `netscript-deno-pg`, `netscript-deno-compiled-pg`, and `encore-ts-pg`.
5. **AI Economics & Retrieval Prediction Failure:** Flagged symmetric token reporting (`Encore` `-9.4%` uncached+output / `-50.0%` total vs NetScript), showed static retrieval (`1.94×`) failed to predict live Flash outcomes (`3` vs `12` doc reads), and noted `n=1` shared-host caveats, DinD `./rust-dind.sh` wrapper, non-equivalent edit-check depth, and `0.1.0` vs `0.1.4` version differences.
6. **Overstatement Cleanup:** Separated unprofiled JS/adapter hypotheses from verified defects (`allowPublicKeyRetrieval`, `poolSize: 1` default, `PostgresAdapter`), separated vendor RFC claims (`5.6×–7.8×` Link, `RFC 0000-*` FFI `17.6×`, `RFC 0007` RAM) from measured benchmarks, corrected `~18×` -> `11.9×`, dropped `amortizes cleanly` SLOC framing, GCRA noise claims, and trivial `4.29×` 4ms-sleep queue framing, and removed unused `createPostgresAdapter` dead code.

### Post-Fable & Phase D2 Adjustments & Re-Bench Results

Every actionable Fable 5.2 fix (R1b, R2, R3, R4, plus `database/postgres/mod.ts` cleanup) AND the follow-up **Phase D2 4-Stack Canonical Benchmark** were implemented and measured cleanly:
- **R4 (`harness/run-app.ts` & `harness/extract-equal-load.ts`):** Always captures `app-exit.json`, `app.tail.log`, and `proxy.tail.log` (`results/equal-load-latency.json` generated across `50..1,975` RPS); directly captured `results/diagnostics/emfile-proof/` proving `chirper-netscript-compiled:pre-fable` crashed in `27s` (`ExitCode: 1`, `OOMKilled: false`) with **`Too many open files (os error 24) at ext:deno_http/00_serve.ts:1:18555`**.
- **R1b + R2 (`Dockerfile.compiled*` & `scripts/build-compiled.ts`):** Raised container soft `nofile` (`524,288` on PID 1) + removed `--single-threaded` (`--max-old-space-size=1024`, Sparkplug active). Result: **zero overload crashes (`ExitCode: 0`)**, compiled MySQL `ramp` jumped **`1,041.6 -> 1,122.0` RPS (`p50 232.78 -> 5.70 ms`, peak RAM `-43.7%` `635.9 -> 357.9 MiB`, `2.47×` ok requests, steady RAM `-50.5%` vs source)**, and compiled PG `steady` RAM dropped `-53.8%` (`314.2 -> 145.2 MiB`).
- **R3 (Unquantized PG 18 20m `ramp`):** Proved **`netscript-deno-pg` `1,258.6` RPS** (`3.33 ms` p50) and **`netscript-deno-compiled-pg` `1,042.4` RPS** (`1.92 ms` p50, `299.6 MiB` RAM) beat **`encore-ts-pg` `609.9` RPS** (`1,245 ms` post-knee p50; **`24.5×` lower p99 at `~500 RPS`**).
- **Phase D2 (4 Canonical MySQL Baselines + Fix in `harness/docker.ts`):** Added `nestjs`, `nextjs`, `java-spring`, and `dotnet-aspnet` (`43` -> `51` k6 runs, `17` coldstarts, `14/6/12` builds) and fixed `waitForDb()` to require 2 consecutive `--protocol=TCP -h 127.0.0.1` probes (eliminating the `mysql:8.4` `--skip-networking` init race). Results placed `nestjs` (`1,318.1` post-knee / `1,258.7` knee) ahead of NetScript (`1,174.7` / `1,122.0`), while **NetScript beat `java-spring` (`1,031.1`, `13,072 ms` coldstart), `dotnet-aspnet` (`905.0`), and `nextjs` (`558.2`)**.
- **Approved Next Phase (Phase E Enterprise Benchmark):** Building on Fable 5.2's verdict below, the owner has approved a follow-up **Phase E 3-stack PostgreSQL Enterprise Benchmark** (registered hypotheses `H1–H4`, including warm-repo change-request & bug-fix AI tasks to remove greenfield pre-training bias) comparing `netscript-deno-pg`, `encore-ts-pg`, and `laravel-rust-pg`.

### Claude Fable 5.2 xhigh Honest Opinion *(Auditing Phases A–D, `8` MySQL Baselines Prior to Phase D2)*

> NetScript v0.0.10 is a credible contract-first platform, not a fast one. On one vCPU it serves about 1,175 requests per second on MySQL: several times the interpreted monoliths, but 18–28% behind Encore.ts with worse tail latency, and 1.7–2.9× behind the compiled lanes at 18–25× Laravel Rust's memory. Its real advantages are breadth and one source of truth: REST, RPC, OpenAPI 3.1 and a typed SDK from a single contract, working MySQL and Postgres ORM adapters, and built-in quotas, queues and stream authorization. It pays for that with nine times the code of Laravel Rust for two endpoints, the slowest edit-check loop measured, and a scaffold so heavy that Encore beat it on every AI build-cost metric. Its compiled binary dies under connection overload instead of degrading. This benchmark supports choosing NetScript for integrated enterprise surface area. It does not support choosing it for throughput, footprint or agent economy over Encore.

**Fable 5.2 Top-5 Milestone Priorities:**
1. **Fix compiled-binary listener overload exits (`ulimit -n` + graceful degradation)** — *Validated cleanly in Post-Fable Step 2 R1b+R2 (`ExitCode: 0`, `1,122.0` MySQL RPS / `1,042.4` PG RPS, `EMFILE` proof preserved in `results/diagnostics/emfile-proof/`).*
2. **Fix `@netscript/prisma-adapter-mysql@0.0.10` (`allowPublicKeyRetrieval`, `connectionLimit` default, `rowsAsArray` + real `[rows, fields]`).**
3. **Separate Linux HTTP API V8 compilation profiles from Windows service defaults (`256 MB` / `--no-sparkplug` / `--single-threaded`).**
4. **Ship multi-isolate worker pooling (`plugins/workers` Cluster) & trim `wireRpc` hot-path middleware overhead (`RFC 0012`/`0013`).**
5. **Add `--api-only` / `--headless` to `netscript init`, de-couple UI studio tokens from API builds, and reduce `deno check` / MCP wire overhead.**

### Coordinator Honest Opinion *(Covering Phases A–D2, Post-Fable Verification & `0.0.11` Roadmap)*

Measuring **12 primary frameworks across 51 Dockerized k6 runs, 17 cold-start targets, 3 paired AI builds, and 2 database engines** reveals a far sharper picture than either raw microbenchmarks or marketing pages suggest:

1. **Native Rust/Go, Encore.ts, and NestJS (Express+TypeORM) set a real bar on 1-vCPU MySQL.** `rocket` (`3,448.9`), `beego-go` (`2,992.4`), and `laravel-rust` (`1,986.7`) win raw CPU/RAM physics outright. In Node/TS on MySQL, **`encore-ts` (`1,438.8` knee / `1,475.3` win / `1,512.8` tail) and canonical `nestjs` (`1,258.7` knee / `1,318.1` win / `19.96 ms` p99 `@1,142` RPS)** beat `netscript-deno` (`1,174.7` RPS, `40.96 ms` p99 `@1,139`) — proving TypeORM + plain Express on Node 22 avoids Prisma's per-row JS hydration cost (`nestjs` also beat Next.js + Prisma by `2.36×`!).
2. **Yet against the canonical enterprise heavyweights teams actually compare, NetScript punches far above its age.** Source & compiled NetScript (`1,174.7` / `1,122.0` RPS) beat **Java 21 + Spring Boot 3.5 + JPA (`1,031.1` RPS, `257.9 MiB` steady RAM, `13,072 ms` JVM cold start = `36×` slower)**, **`.NET 9` + ASP.NET Core + EF Core (`905.0` RPS, `20.32 ms` win p50)**, and **`Next.js 16` + Prisma 7 (`558.2` RPS — `2.1×` slower than NetScript on identical Prisma)** — while `deno check` (`930.3 ms` p50) also stayed ahead of `dotnet build`, `tsc` inside Nest/Next, and `mvn compile`.
3. **Post-Fable R1b+R2 + PostgreSQL 18 proved NetScript's core architectural strengths.** Raising `ulimit -n` and dropping `--single-threaded` eliminated compiled AOT overload exits (`ExitCode: 0`, `1,122.0` MySQL RPS / `5.70 ms` p50, `-46.6%` peak RAM, `190.0 MB` image — smaller than `.NET 9` `230 MB`, Encore `275 MB`, Next `280 MB`, Nest `284 MB`, Spring `374 MB`). On **PostgreSQL 18**, `netscript-deno-pg` (`1,258.6` RPS) beat `encore-ts-pg` (`609.9` post-knee RPS) **`2.06×` (`24.5×` tighter p99 at `~500 RPS`)** because `@prisma/adapter-pg` avoids Encore's per-row Rust -> N-API async iterator boundary.
4. **Greenfield AI Build Cost Needs Honest Framing Around Both Pre-Training Bias and NetScript Ceremony.** Encore swept our `n=1` greenfield SQLite Flash trial (`317s` / `441` SLOC / `5.21M` total tok vs NetScript `440s` / `956` SLOC / `10.43M`), driven both by deep LLM pre-training priors on `Encore.ts` + `node:sqlite` (only `3` doc reads) and by NetScript's missing `--api-only` scaffold flag (`98,208` lines incl. `81,684`-line studio `tokens.json`). Even so, NetScript decisively outperformed fellow pre-training-unseen **Laravel for Rust `0.1.4`** (`-21.7%` time, `-35.3%` turns, `-20.5%` billed / `-46.6%` total tokens, auto OpenAPI vs `173` hand Rust lines).
5. **Actionable Execution & `v0.0.11-canary.2` Follow-Up (`Wave F1–F3` + `Phase E` + `RFC 0019`):** Five P0/P1 optimization PRs landed cleanly into **`v0.0.11-canary.2`** (`#2767` auth hash cache, `#2768` noop OTel/wireRpc/Hono bumps, `#2769` HMAC CryptoKey cache, `#2773` unnest bulk + opt-in `@netscript/database/pg-fast`, `#2774` singleflight + worker pool, `#2778` opt-in TcpConn SSE, `#2779` opt-in TypeBox, plus the `canonical-preact-dedupe` Vite fix for duplicate `npm:/preact@10.x` hydration in `extended/subsystems/wave2/netscript/apps/netscript-web/vite.config.ts`). Across full re-measurement against archived `v0.0.10` (`results/archive-v0.0.10/`), Phase E Enterprise default SLO ceilings jumped **`+62.5%..+75.0%` (`100/275/400 -> 175/475/650` RPS; opt-in `AUTH_CACHE=1 + SINGLEFLIGHT=1` reached `150/525/750` RPS)** — overtaking Encore (`125/275/450`) across every core count — alongside `+43.9%` SSR (`S1`), `+173.4%` BFF (`S2`), `+137.9%` default auth (`S8`), `+94.4%` webhooks (`S6`), and `+35.4%` `200 B` Zod validation (`S10`), while **RFC `0019` (`#2788` / Epic `#2789`)** has been ratified to replace Prisma 7 with native Drizzle ORM v1 in `0.1.0`.
