# Phase F Wave F2 Report (`NetScript v0.0.11-canary.2`): Frontend SSR/Lighthouse (`S1`), BFF Consumers (`S2`), Auth Seams (`S8`) & 3-Bucket LOC

> **Benchmark Run (`NetScript v0.0.11-canary.2` Default + Opt-In `AUTH_CACHE=1`):** `results/subsystems/wave2/summary.json` (`wave: F-Wave2`, `mode: full`, `14/14` targets passed, `0` failed; archived `0.0.10` baseline at `results/archive-v0.0.10/subsystems/wave2/summary.json`)  
> **3-Bucket LOC Audit:** `2026-12-02T20:44:53.159Z` (`results/subsystems/wave2/loc-audit.json`)

---

## 1. Execution Scope & Hardware Isolation

All 14 Wave F2 targets executed sequentially inside `framework-bench-dind` with `--cpus=1.0 --cpuset-cpus=2`, zero swap, and `--ulimit nofile=65536:65536`:

- **`S1` (`5` targets — `netscript`, `nextjs`, `rails`, `dotnet-blazor`, `laravel-rust`):** Full-stack SSR (`50` seeded chirps), detail/404 routes, progressive chunked streaming (`/stream?delayMs=150`), interactive DOM filtering, live SSE DOM updates (`/events` + `/publish`), `16`-concurrency SSR load, `5`-trial cold start, and containerized Chromium Playwright + Lighthouse (`chirper-wave2-lighthouse:latest`, pinned on `cpuset=3,11`, `5` cold + `5` warm runs per target).
- **`S2` (`5` targets — `netscript` [`in-process`, `http`], `encore`, `nestjs`, `laravel-rust`):** 3-hop BFF composition (`GET /bff/dashboard`), auth + invalid-input checks, `Authorization` + W3C `traceparent` forwarding, `X-Cache` hit/miss/bypass lifecycle, cache invalidation latency, and `16`-concurrency uncached (`4s`) / cached (`2.5s`) load.
- **`S8` (`4` targets — `netscript`, `encore`, `nestjs`, `laravel-rust`):** Public baseline vs. protected HS256/bearer requests, RBAC `401` / `403` rejection throughput, auth latency overhead, and live `/auth/revoke` SSE stream termination (`<= 2.0s`).

---

## 2. Track S1 — Frontend SSR, Streaming, Hydration & Lighthouse (`5/5` Passed)

### 2.1 Server SSR, Streaming, Cold Start & Browser Payload

| Target (`stack-variant`) | SSR RPS (`c=16`, `p50 / p99 ms`) | Stream TTFC / Total (`delayMs=150`) | Cold Start min / p50 / p95 / max (`ms`) | DOM Nodes | Client JS Raw / Gzip (`KB`, bundles) | Hydration (`ms`) | Live SSE DOM p50 / p99 (`ms`) | App Img (`MB`) | App Peak CPU% / RAM (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `netscript-s1` (`0.0.11-canary.2`) | 685.50 (`23.84 / 50.22`) | 6.65 / 155.14 | 371.81 / 459.63 / 480.84 / 482.29 | 579 | 105.54 / 37.82 (`12`) | 660 | **17.94** / **31.59** | 443.21 | 102.50 / 210.30 |
| `nextjs-s1` | 104.08 (`147.33 / 323.16`) | 6.37 / 156.87 | 533.84 / 551.50 / 624.88 / 626.78 | 289 | 449.98 / 134.39 (`6`) | 1119 | 41.64 / 75.26 | 270.06 | 96.35 / 125.80 |
| `rails-s1` | 2072.11 (`6.79 / 23.27`) | 4.70 / 155.11 | 1786.58 / 1805.12 / 2087.76 / 2128.47 | 175 | 1.24 / 0.58 (`1`) | **402** | 25.13 / 51.43 | 563.13 | 102.24 / 175.50 |
| `dotnet-blazor-s1` | 1224.70 (`11.51 / 31.24`) | 11.62 / 162.91 | 557.91 / 624.39 / 713.85 / 735.80 | 177 | 184.19 / 51.65 (`2`) | 647 | 20.22 / 35.67 | 224.16 | 101.15 / 67.39 |
| `laravel-rust-s1` | **10319.91** (`1.51 / 4.29`) | **1.51** / **152.12** | **162.94 / 180.80 / 236.96 / 246.60** | 175 | **1.17 / 0.55** (`1`) | 453 | 22.59 / 39.25 | **103.42** | 99.27 / **7.55** |

*All 5 targets passed `ssrCheck` (`status: 200`, `detail200`, `detail404`, `hasSemanticElements`, `hasSeededChirps`), `shellBeforeDeferred: true`, interactive `filterPassed: true` (`50 -> 10 -> 50`), and `eventsConnected: true`.*

### 2.2 Containerized Lighthouse (`5` Cold + `5` Warm Runs, Median)

| Target | Cold Perf / A11y / BP / SEO | Cold FCP / LCP (`ms`) | Warm Perf / A11y / BP / SEO | Warm FCP / LCP (`ms`) | Cold & Warm TBT / CLS |
|---|---|---:|---|---:|---:|
| `netscript-s1` (`0.0.11-canary.2`) | 99 / 99 / 79 / 100 | 747.10 / 851.73 | **100** / 99 / 79 / 100 | 267.37 / 281.50 | `0` / `0` |
| `nextjs-s1` | **100** / 100 / 79 / 100 | 213.35 / 471.59 | **100** / 100 / 79 / 100 | **184.78** / 211.83 | `0` / `0` |
| `rails-s1` | **100** / 100 / 79 / 100 | **204.83** / **254.76** | **100** / 100 / 79 / 100 | 195.11 / **202.17** | `0` / `0` |
| `dotnet-blazor-s1` | **100** / 100 / 61 / 100 | 431.55 / 541.17 | **100** / 100 / 61 / 100 | 284.48 / 366.73 | `0` / `0` |
| `laravel-rust-s1` | **100** / 100 / 79 / 100 | 263.68 / 263.68 | **100** / 100 / 79 / 100 | 196.26 / 204.48 | `0` / `0` |

### Key S1 Findings

1. **Duplicate-Preact Root Cause & `@netscript/fresh/vite` Fix (`canonical-preact-dedupe`):**
   - Upgrading Wave F2 `netscript-s1` from `0.0.10` to `0.0.11-canary.2` initially hit a Vite `preact@10.x` dual-instance mismatch (`__H` internal hook context error during client hydration) caused by resolving both bare `preact` and `npm:/preact@10.x` specs across JSR `@netscript/fresh` vs workspace imports without `@netscript/fresh/vite` deduplicating versioned `npm:`/`preact@` specifiers. Adding the `canonical-preact-dedupe` `enforce: 'pre'` Vite plugin before `fresh(...)` in `extended/subsystems/wave2/netscript/apps/netscript-web/vite.config.ts` normalized every `^(?:npm:\/?)?preact(?:@[^/]+)?(\/.*)?$` specifier onto a single canonical `preact` resolution (upstream tracking: `@netscript/fresh/vite` plugin bump for `0.0.11`).
2. **Fresh 2 Islands (`netscript-s1`) vs. Next.js 16 App Router (`nextjs-s1`):**
   - `netscript-s1` (`0.0.11-canary.2` + `canonical-preact-dedupe`, `Fresh 2 + @netscript/fresh-ui` `studio-utility`, Preact Signals `ChirpFeed` island) sustains **`685.50` SSR RPS (`23.84 ms` p50, `50.22 ms` p99)** — up **`+43.9%` over `0.0.10` (`476.51` RPS, `33.74 / 85.13 ms`)** and **`6.59×` higher SSR throughput than `nextjs-s1` (`104.08` RPS, `147.33 / 323.16 ms`)**.
   - On the wire, Fresh 2 ships **`105.54 KB` raw / `37.82 KB` gzip** across `12` small modules, **`4.26×` smaller raw (`3.55×` smaller gzip) than `nextjs-s1` (`449.98 KB` raw / `134.39 KB` gzip)** and **`1.75×` smaller raw than `dotnet-blazor-s1` (`184.19 KB` / `51.65 KB`)**, cutting hydration (`740 -> 660` ms) and live SSE-to-DOM latency (**`21.52 -> 17.94 ms` p50, `31.59 ms` p99**, fastest among all 5 stacks).
   - Cold-start p50 improved **`-34.0%` (`695.96 -> 459.63 ms`, beating both `nextjs-s1` `551.50 ms` and `dotnet-blazor-s1` `624.39 ms`)**, while 16-concurrency 1-vCPU peak SSR RAM dropped **`-64.8%` (`598.10 -> 210.30 MiB`)** (`443.21 MB` image). Lighthouse holds `99` Cold / **`100` Warm** Performance with `0 ms` TBT and `0` CLS (`747.10 / 851.73 ms` cold -> `267.37 / 281.50 ms` warm FCP/LCP).
3. **Server Templates & Native Compiled SSR:**
   - `laravel-rust-s1` sets the server SSR ceiling at **`10,319.91` RPS (`1.51 ms` TTFC, `180.80 ms` cold start, `7.55 MiB` peak RAM)** using minimal HTML + `1.17 KB` (`0.55 KB` gzip) inline client JS (`100 / 100` Perf).
   - `rails-s1` achieves **`2,072.11` SSR RPS (`6.79 ms` p50)** with `1.24 KB` (`0.58 KB` gzip) JS and fastest Lighthouse cold/warm LCP (**`254.76 / 202.17 ms`**), trading a **`1,805.12 ms`** Puma/Rails boot time and `563.13 MB` image.
   - `dotnet-blazor-s1` hits **`1,224.70` SSR RPS** at `67.39 MiB` RAM (`blazor.web.js` `184.19 / 51.65 KB`, Best Practices `61` vs. `79` on HTTP peers).

---

## 3. Track S2 — Typed Service Consumers & BFF Composition (`5/5` Passed)

Each target composed 3 downstream endpoints (`feed`, `author stats`, `unread notifications`) behind `GET /bff/dashboard`, propagating `Authorization` and W3C `traceparent`, handling `401` / `400|422` errors, and exercising `X-Cache: MISS -> HIT -> /bff/invalidate -> MISS`.

| Target (`stack-variant`) | Mode | Uncached 3-Hop RPS (`c=16`, `p50 / p99 ms`) | Cached RPS (`c=16`, `p50 / p99 ms`) | Cache Stats (`hits / misses / hops`) | Invalidate (`ms`) | App Img (`MB`) | App Peak CPU% / RAM (`MiB`) |
|---|---|---:|---:|---|---:|---:|---:|
| `netscript-s2-in-process` (`0.0.11-canary.2`) | `in-process` | 1310.61 (`10.32 / 37.72`) | 7479.60 (`2.05 / 4.25`) | `18716 / 3 / 15804` | 6.60 | 212.26 | 101.94 / 168.60 |
| `netscript-s2-http` (`0.0.11-canary.2`) | `http` | 830.30 (`16.78 / 55.18`) | 6943.13 (`2.14 / 5.84`) | `17376 / 3 / 9999` | 11.45 | 212.26 | 102.27 / 153.90 |
| `encore-s2` | `http` | 627.89 (`22.51 / 66.02`) | 5014.37 (`3.01 / 7.21`) | `12548 / 3 / 7569` | 8.26 | 271.22 | 102.57 / 127.20 |
| `nestjs-s2` | `http` | 507.56 (`26.53 / 71.82`) | 4479.56 (`2.97 / 10.65`) | `11215 / 3 / 6132` | 13.46 | 237.76 | 101.32 / 144.30 |
| `laravel-rust-s2` | `in-process` | **19086.22** (`0.77 / 2.39`) | **18724.71** (`0.80 / 2.26`) | `46826 / 3 / 229074` | **0.30** | **103.42** | 98.49 / **7.04** |

### Key S2 Findings

1. **`@netscript/sdk/in-process` & `0.0.11-canary.2` Telemetry/Service Speedups (`netscript-s2-in-process` vs. `netscript-s2-http` & TS Peers):**
   - With `0.0.11-canary.2` short-circuiting noop OTel spans and trimming hot-path allocations (`#2768`), **`netscript-s2-in-process` jumped `+173.4%` (`479.46 -> 1,310.61` uncached 3-hop RPS; `p50 29.45 -> 10.32 ms`)** and **`netscript-s2-http` jumped `+97.9%` (`419.59 -> 830.30` uncached RPS)** — pushing **both NetScript S2 variants decisively ahead of `encore-s2` (`627.89` uncached RPS, `2.09×` faster via `in-process`) and `nestjs-s2` (`507.56` RPS, `2.58×` faster)**.
   - In-process transport delivers **`+57.8%` higher uncached 3-hop throughput than loopback HTTP (`1,310.61` vs. `830.30` RPS)** and `-38.5%` lower p50 (`10.32` vs. `16.78 ms`) while still preserving full `@netscript/service` Zod contract validation across 3 hops (`laravel-rust-s2` compiled Rust in-process remains `19,086.22` RPS at `7.04 MiB`).
2. **Cached BFF Lead:**
   - Once `@netscript/sdk/cache` (`MISS -> HIT`) engages, NetScript leads all TypeScript peers at **`7,479.60` (`in-process`, `+63.8%` over `0.0.10`'s `4,565.72`) and `6,943.13` (`http`, `+55.8%` over `0.0.10`) cached RPS (`2.05`–`2.14 ms` p50, `4.25`–`5.84 ms` p99)**, outperforming `encore-s2` (`5,014.37` RPS, `+49.2%`) and `nestjs-s2` (`4,479.56` RPS, `+67.0%`).

---

## 4. Track S8 — Auth & Security Seams (`4/4` Passed)

All 4 targets verified `401` on missing/bad JWT, `403` role denial (`reader` on `/protected/admin` and `/protected/publish`; `writer` on `/protected/admin`), `200` on authorized routes, and sub-`2s` live SSE stream revocation + `401` post-revoke rejection.

| Target | Public RPS (`p50 / p99 ms`) | Protected Valid RPS (`p50 / p99 ms`) | `401` Reject RPS (`p50 / p99`) | `403` Reject RPS (`p50 / p99`) | Retention (%) | Auth Overhead (`us`) | Live Revoke (`ms`) | App Img (`MB`) | App Peak CPU% / RAM (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `netscript-s8` (`0.0.11-canary.2` default) | **30657.33** (`0.50 / 2.28`) | 7817.59 (`1.67 / 7.15`) | 9420.57 (`1.43 / 6.45`) | 5321.43 (`2.69 / 8.07`) | 25.50% | 1170 | 1.22 | 211.84 | 103.07 / 142.60 |
| `netscript-s8-cached-auth` *(opt-in `AUTH_CACHE=1`)* | 27905.75 (`0.51 / 2.74`) | 18961.67 (`0.73 / 3.00`) | 8701.35 (`1.57 / 6.48`) | 7940.14 (`1.83 / 5.00`) | 67.95% | 220 | 1.56 | 211.84 | 103.62 / 146.10 |
| `encore-s8` | 18217.22 (`0.69 / 5.02`) | 12401.63 (`1.05 / 4.73`) | 11804.89 (`1.09 / 5.33`) | 11323.19 (`1.23 / 4.16`) | 68.08% | 360 | 1.32 | 271.22 | 95.53 / 106.80 |
| `nestjs-s8` | 5259.60 (`2.25 / 13.30`) | 6373.91 (`1.93 / 9.06`) | 6452.55 (`1.97 / 8.79`) | 5604.95 (`2.22 / 9.41`) | 121.19% | 0 | 0.62 | 237.76 | 102.28 / 107.30 |
| `laravel-rust-s8` | 24900.49 (`0.55 / 2.31`) | **24436.99** (`0.61 / 1.92`) | **22383.23** (`0.65 / 2.24`) | **21686.18** (`0.71 / 2.02`) | **98.14%** | **60** | **0.42** | **103.42** | 90.23 / **6.52** |

### Key S8 Findings

1. **`0.0.11-canary.2` Default Auth Speedup + Separate Opt-In Revocable Cache (`AUTH_CACHE=1`):**
   - **Default (`0.0.11-canary.2`):** Eliminating redundant per-request `hashSubject`/`digest` overhead (`#2767`) plus noop OTel/RPC trim (`#2768`) jumped unauthenticated public routes **`+83.3%` (`16,726.18 -> 30,657.33` RPS, surpassing `laravel-rust-s8` `24,900.49`)** and lifted default protected routes **`2.38×` (`3,286.07 -> 7,817.59` RPS, `1.67 ms` p50, ahead of `nestjs-s8` `6,373.91` RPS)** while cutting per-request auth overhead by **`67.4%` (`3,590 -> 1,170 us`)**, `401` (`5,812.71 -> 9,420.57` RPS), `403` (`2,305.45 -> 5,321.43` RPS), and revoke time (`1.87 -> 1.22 ms`).
   - **Opt-In (`AUTH_CACHE=1`, `results/subsystems/wave2/s8/netscript-s8-cached-auth/run-1/result.json`):** Enabling NetScript's opt-in revocable verified-token cache (`#2767`) further lifts protected throughput to **`18,961.67` RPS (`0.73 ms` p50, `3.00 ms` p99, `220 us` overhead, `67.95%` retention)** — **`+52.9%` faster than Rust-accelerated `encore-s8` (`12,401.63` RPS, `360 us`)** — while preserving immediate live token revocation (**`1.56 ms`** termination and `401` post-revoke status).
2. **Rust-Accelerated Auth Boundary vs. Node Express:**
   - `encore-s8` validates `authHandler` inside Encore's Rust runtime (`68.08%` retention, `12,401.63` protected RPS, `11,804.89` `401`, `11,323.19` `403`). Default `netscript-s8` now leads `nestjs-s8` (`7,817.59` vs. `6,373.91` protected RPS), while `laravel-rust-s8` still leads all stacks (`24,436.99` protected RPS, `60 us`, `0.42 ms` revoke, `6.52 MiB` RAM).

---

## 5. Symmetric 3-Bucket LOC Audit (`results/subsystems/wave2/loc-audit.json`)

Per `extended/subsystems/wave1/harness/analyze-loc.ts`, **`S1` frontend projects (`netscript`, `nextjs`, `rails`, `dotnet-blazor`, `laravel-rust`) carry `activeScopePolicy: "include-ui"`** so `apps/*-web/` UI files stay inside active scope, whereas API-only `encore` and `nestjs` carry `exclude-untouched-ui`.

### 5.1 Cross-Stack 3-Bucket LOC Summary

| Stack | Tracks | Policy | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Recorded `cliCommandsUsed` |
|---|---|---|---|---:|---:|---:|---:|---|
| `netscript` | `S1`, `S2`, `S8` | `include-ui` | `cli-scaffolded` | **1355** | 38370 | 85800 | 125525 | `netscript init wave2-chirper --app-name netscript-web --db postgres --cache --cache-backend redis --no-aspire --no-git --ci --yes --force`, `netscript plugin install auth`, `netscript plugin install streams`, `netscript service add --name s2-bff --with-client`, `netscript service add --name s8-auth`, `netscript generate plugins --verbose`, `netscript ui:add island chirp-feed --app netscript-web`, `netscript ui:init --app netscript-web --theme theme-studio-utility --force` |
| `laravel-rust` | `S1`, `S2`, `S8` | `include-ui` | `standalone-packages` | **1609** | 0 | 0 | 1609 | `cargo build --release` |
| `encore` | `S2`, `S8` | `exclude-untouched-ui` | `standalone-packages` | **1139** | 0 | 60 | 1199 | `encore build docker`, `tsc --noEmit` |
| `nestjs` | `S2`, `S8` | `exclude-untouched-ui` | `standalone-packages` | **966** | 0 | 4353 | 5319 | `nest build`, `tsc --noEmit` |
| `nextjs` | `S1` only | `include-ui` | `standalone-packages` | **573** | 0 | 1259 | 1832 | `next build`, `tsc --noEmit` |
| `dotnet-blazor` | `S1` only | `include-ui` | `standalone-packages` | **472** | 0 | 0 | 472 | `dotnet publish` |
| `rails` | `S1` only | `include-ui` | `standalone-packages` | **410** | 0 | 0 | 410 | `rails / bundle` |

### 5.2 Per-Directory / Track Breakdown (`netscript` & `encore`)

| Sub-Directory | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` |
|---|---|---:|---:|---:|---:|
| `netscript/apps/netscript-web` (`S1` Fresh 2 + Fresh UI) | `cli-scaffolded` | **404** | 29364 | 81993 | 111761 |
| `netscript/services/s2-bff` | `cli-scaffolded` | **375** | 383 | 0 | 758 |
| `netscript/services/s8-auth` | `cli-scaffolded` | **442** | 383 | 0 | 825 |
| `netscript/services/_shared` | `cli-scaffolded` | 0 | 63 | 0 | 63 |
| `netscript/contracts` | `cli-scaffolded` | **49** | 216 | 0 | 265 |
| `netscript/auth`, `streams`, `plugins`, `database` | `cli-scaffolded` | 0 | 1140 | 38 | 1178 |
| `netscript/docker` | `cli-scaffolded` | **54** | 0 | 0 | 54 |
| `encore/tracks/s2-bff` | `standalone-packages` | **445** | 0 | 0 | 445 |
| `encore/tracks/s8-auth` | `standalone-packages` | **431** | 0 | 0 | 431 |

*Notice `netscript`'s `S1` (`404` `handDeltaSloc` in `apps/netscript-web`) + `S2` (`375`) + `S8` (`442`) uses **`1,355` total `handDeltaSloc` (`-15.8%` vs. `laravel-rust`'s `1,609` SLOC across `S1`+`S2`+`S8`)**, while `S1`-only standalone peers `rails` (`410`), `dotnet-blazor` (`472`), and `nextjs` (`573`) stay comparable to NetScript's `S1` delta (`404`).*
