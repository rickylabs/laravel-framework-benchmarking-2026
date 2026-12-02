# Phase F Wave F2 Report: Frontend SSR/Lighthouse (`S1`), BFF Consumers (`S2`), Auth Seams (`S8`) & 3-Bucket LOC

> **Benchmark Run:** `results/subsystems/wave2/summary.json` (`wave: F-Wave2`, `mode: full`, `14/14` targets passed, `0` failed)  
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
| `netscript-s1` | 476.51 (`33.74 / 85.13`) | 5.71 / 155.03 | 650.90 / 695.96 / 894.55 / 940.54 | 579 | 103.38 / 37.08 (`12`) | 740 | 21.52 / **32.85** | 443.10 | 102.30 / 598.10 |
| `nextjs-s1` | 104.08 (`147.33 / 323.16`) | 6.37 / 156.87 | 533.84 / 551.50 / 624.88 / 626.78 | 289 | 449.98 / 134.39 (`6`) | 1119 | 41.64 / 75.26 | 270.06 | 96.35 / 125.80 |
| `rails-s1` | 2072.11 (`6.79 / 23.27`) | 4.70 / 155.11 | 1786.58 / 1805.12 / 2087.76 / 2128.47 | 175 | 1.24 / 0.58 (`1`) | **402** | 25.13 / 51.43 | 563.13 | 102.24 / 175.50 |
| `dotnet-blazor-s1` | 1224.70 (`11.51 / 31.24`) | 11.62 / 162.91 | 557.91 / 624.39 / 713.85 / 735.80 | 177 | 184.19 / 51.65 (`2`) | 647 | **20.22** / 35.67 | 224.16 | 101.15 / 67.39 |
| `laravel-rust-s1` | **10319.91** (`1.51 / 4.29`) | **1.51** / **152.12** | **162.94 / 180.80 / 236.96 / 246.60** | 175 | **1.17 / 0.55** (`1`) | 453 | 22.59 / 39.25 | **103.42** | 99.27 / **7.55** |

*All 5 targets passed `ssrCheck` (`status: 200`, `detail200`, `detail404`, `hasSemanticElements`, `hasSeededChirps`), `shellBeforeDeferred: true`, interactive `filterPassed: true` (`50 -> 10 -> 50`), and `eventsConnected: true`.*

### 2.2 Containerized Lighthouse (`5` Cold + `5` Warm Runs, Median)

| Target | Cold Perf / A11y / BP / SEO | Cold FCP / LCP (`ms`) | Warm Perf / A11y / BP / SEO | Warm FCP / LCP (`ms`) | Cold & Warm TBT / CLS |
|---|---|---:|---|---:|---:|
| `netscript-s1` | 99 / 99 / 79 / 100 | 743.65 / 843.65 | **100** / 99 / 79 / 100 | 263.30 / 269.72 | `0` / `0` |
| `nextjs-s1` | **100** / 100 / 79 / 100 | 213.35 / 471.59 | **100** / 100 / 79 / 100 | **184.78** / 211.83 | `0` / `0` |
| `rails-s1` | **100** / 100 / 79 / 100 | **204.83** / **254.76** | **100** / 100 / 79 / 100 | 195.11 / **202.17** | `0` / `0` |
| `dotnet-blazor-s1` | **100** / 100 / 61 / 100 | 431.55 / 541.17 | **100** / 100 / 61 / 100 | 284.48 / 366.73 | `0` / `0` |
| `laravel-rust-s1` | **100** / 100 / 79 / 100 | 263.68 / 263.68 | **100** / 100 / 79 / 100 | 196.26 / 204.48 | `0` / `0` |

### Key S1 Findings

1. **Fresh 2 Islands (`netscript-s1`) vs. Next.js 16 App Router (`nextjs-s1`):**
   - `netscript-s1` (`Fresh 2 + @netscript/fresh-ui` `studio-utility`, Preact Signals `ChirpFeed` island) sustains **`476.51` SSR RPS (`33.74 ms` p50, `85.13 ms` p99) — `4.58×` higher SSR throughput than `nextjs-s1` (`104.08` RPS, `147.33 / 323.16 ms`)**.
   - On the wire, Fresh 2 ships **`103.38 KB` raw / `37.08 KB` gzip** across `12` small modules, **`4.35×` smaller raw (`3.62×` smaller gzip) than `nextjs-s1` (`449.98 KB` raw / `134.39 KB` gzip)** and **`1.78×` smaller raw than `dotnet-blazor-s1` (`184.19 KB` / `51.65 KB`)**, yielding faster hydration (`740` vs. `1,119 ms`) and nearly `2×` lower live SSE-to-DOM push latency (`21.52 / 32.85 ms` vs. `41.64 / 75.26 ms`).
   - Cold-cache FCP/LCP (`743.65 / 843.65 ms`) reflects 12 uncached Fresh/UI/Preact module requests + stylesheet parsing (dropping to **`263.30 / 269.72 ms`** with **`100` Performance** once warmed, `0 ms` TBT and `0` CLS throughout).
   - **Resource Cost of Fresh 2 + Fresh UI:** Under 16-concurrency 1-vCPU SSR rendering, `netscript-s1` builds to **`443.10 MB`** on disk and peaks at **`598.10 MiB`** RAM (`579` DOM nodes from Fresh UI `PageHeader` + design-system layout), **`4.75×` more RAM than `nextjs-s1` (`125.80 MiB`)** and **`79.2×` more than `laravel-rust-s1` (`7.55 MiB`)**.
2. **Server Templates & Native Compiled SSR:**
   - `laravel-rust-s1` sets the server SSR ceiling at **`10,319.91` RPS (`1.51 ms` TTFC, `180.80 ms` cold start, `7.55 MiB` peak RAM)** using minimal HTML + `1.17 KB` (`0.55 KB` gzip) inline client JS (`100 / 100` Perf).
   - `rails-s1` achieves **`2,072.11` SSR RPS (`6.79 ms` p50)** with `1.24 KB` (`0.58 KB` gzip) JS and fastest Lighthouse cold/warm LCP (**`254.76 / 202.17 ms`**), trading a **`1,805.12 ms`** Puma/Rails boot time and `563.13 MB` image.
   - `dotnet-blazor-s1` hits **`1,224.70` SSR RPS** at `67.39 MiB` RAM (`blazor.web.js` `184.19 / 51.65 KB`, Best Practices `61` vs. `79` on HTTP peers).

---

## 3. Track S2 — Typed Service Consumers & BFF Composition (`5/5` Passed)

Each target composed 3 downstream endpoints (`feed`, `author stats`, `unread notifications`) behind `GET /bff/dashboard`, propagating `Authorization` and W3C `traceparent`, handling `401` / `400|422` errors, and exercising `X-Cache: MISS -> HIT -> /bff/invalidate -> MISS`.

| Target (`stack-variant`) | Mode | Uncached 3-Hop RPS (`c=16`, `p50 / p99 ms`) | Cached RPS (`c=16`, `p50 / p99 ms`) | Cache Stats (`hits / misses / hops`) | Invalidate (`ms`) | App Img (`MB`) | App Peak CPU% / RAM (`MiB`) |
|---|---|---:|---:|---|---:|---:|---:|
| `netscript-s2-in-process` | `in-process` | 479.46 (`29.45 / 88.93`) | 4565.72 (`3.24 / 8.37`) | `11430 / 3 / 5796` | 11.43 | 212.03 | 102.60 / 167.50 |
| `netscript-s2-http` | `http` | 419.59 (`34.09 / 96.89`) | 4455.24 (`3.29 / 9.12`) | `11154 / 3 / 5058` | 14.51 | 212.03 | 102.52 / 146.90 |
| `encore-s2` | `http` | 627.89 (`22.51 / 66.02`) | 5014.37 (`3.01 / 7.21`) | `12548 / 3 / 7569` | 8.26 | 271.22 | 102.57 / 127.20 |
| `nestjs-s2` | `http` | 507.56 (`26.53 / 71.82`) | 4479.56 (`2.97 / 10.65`) | `11215 / 3 / 6132` | 13.46 | 237.76 | 101.32 / 144.30 |
| `laravel-rust-s2` | `in-process` | **19086.22** (`0.77 / 2.39`) | **18724.71** (`0.80 / 2.26`) | `46826 / 3 / 229074` | **0.30** | **103.42** | 98.49 / **7.04** |

### Key S2 Findings

1. **`@netscript/sdk/in-process` vs. Loopback HTTP (`netscript-s2-in-process` vs. `netscript-s2-http`):**
   - `createInProcessServiceClient` lifts uncached 3-hop BFF throughput by **`+14.3%` (`479.46` vs. `419.59` RPS)** and trims latency (**`29.45` vs. `34.09 ms` p50, `-13.6%`; `88.93` vs. `96.89 ms` p99**).
   - Because `createInProcessServiceClient` still constructs Web `Request`/`Response` objects and executes full `@netscript/service` Zod contract validation and routing across `inProcessInternal.app.fetch` (`services/s2-bff/src/main.ts`), bypassing TCP sockets yields a modest socket-syscall saving (`~4.6 ms` across 3 parallel hops on 1 vCPU) rather than eliminating serialization/validation CPU — unlike `laravel-rust-s2` direct in-process Rust dispatch (`19,086.22` uncached RPS at `7.04 MiB`).
2. **TS Peers & Caching Convergence:**
   - Once `@netscript/sdk/cache` (`MISS -> HIT`) engages, all three TypeScript frameworks converge tightly between **`4,455` and `5,014` cached RPS (`7.21`–`10.65 ms` p99)**, with `encore-s2` holding an uncached lead over NetScript `in-process` (**`627.89` vs. `479.46` RPS**, `+31.0%`) and `nestjs-s2` (`507.56` RPS) sitting between them.

---

## 4. Track S8 — Auth & Security Seams (`4/4` Passed)

All 4 targets verified `401` on missing/bad JWT, `403` role denial (`reader` on `/protected/admin` and `/protected/publish`; `writer` on `/protected/admin`), `200` on authorized routes, and sub-`2s` live SSE stream revocation + `401` post-revoke rejection.

| Target | Public RPS (`p50 / p99 ms`) | Protected Valid RPS (`p50 / p99 ms`) | `401` Reject RPS (`p50 / p99`) | `403` Reject RPS (`p50 / p99`) | Retention (%) | Auth Overhead (`us`) | Live Revoke (`ms`) | App Img (`MB`) | App Peak CPU% / RAM (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `netscript-s8` | 16726.18 (`0.81 / 4.46`) | 3286.07 (`4.40 / 11.75`) | 5812.71 (`2.18 / 11.13`) | 2305.45 (`6.29 / 16.78`) | 19.65% | 3590 | 1.87 | 211.61 | 102.32 / 140.30 |
| `encore-s8` | 18217.22 (`0.69 / 5.02`) | 12401.63 (`1.05 / 4.73`) | 11804.89 (`1.09 / 5.33`) | 11323.19 (`1.23 / 4.16`) | 68.08% | 360 | 1.32 | 271.22 | 95.53 / 106.80 |
| `nestjs-s8` | 5259.60 (`2.25 / 13.30`) | 6373.91 (`1.93 / 9.06`) | 6452.55 (`1.97 / 8.79`) | 5604.95 (`2.22 / 9.41`) | 121.19% | 0 | 0.62 | 237.76 | 102.28 / 107.30 |
| `laravel-rust-s8` | **24900.49** (`0.55 / 2.31`) | **24436.99** (`0.61 / 1.92`) | **22383.23** (`0.65 / 2.24`) | **21686.18** (`0.71 / 2.02`) | **98.14%** | **60** | **0.42** | **103.42** | 90.23 / **6.52** |

### Key S8 Findings

1. **NetScript AuthN + AuthZ Pipeline Overhead (`3,590 us`, `19.65%` Retention):**
   - Unauthenticated `netscript-s8` routes (`allowAnonymous`) match `encore-s8` closely (**`16,726.18` vs. `18,217.22` RPS**, `0.81` vs. `0.69 ms` p50).
   - Once `@netscript/service/auth` executes `withAuthn` (`createCompositeAuthenticator([staticAuth, jwtAuth])` + `AsyncLocalStorage` query-token wrapper) + `withAuthz` (`createScopeAuthorizer`), throughput drops to **`3,286.07` RPS (`4.40 ms` p50)** and `403` RBAC rejections drop further to **`2,305.45` RPS** because `Response.json` replacement + async WebCrypto HS256/composite authenticator dispatch run per protected request (`services/s8-auth/src/{main,auth}.ts`).
2. **Rust-Accelerated Auth Boundary vs. Node Express:**
   - `encore-s8` validates `authHandler` inside Encore's Rust runtime and retains **`68.08%` (`12,401.63` RPS, `360 us`)**, **`3.77×` higher protected RPS than `netscript-s8`**, while keeping `401` (`11,804.89`) and `403` (`11,323.19`) rejections above `11k` RPS without event-loop stall.
   - `nestjs-s8` (`Express`) starts from a lower public ceiling (`5,259.60` RPS vs. warmed `6,373.91` RPS protected, `121.19%` retention), still `1.94×` ahead of `netscript-s8` on protected traffic.
   - `laravel-rust-s8` retains **`98.14%` (`24,436.99` protected RPS, `60 us`)** and revokes active SSE streams in **`0.42 ms`** at **`6.52 MiB`** peak RAM.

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
