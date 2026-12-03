# Spike Lane 5 Report: Fresh 3 + Vite 8 + Nitro v3 (`fresh3-vite8-nitro`)

> **Date:** 2026-12-03  
> **Spike Artifacts:** `extended/spikes/fresh3-vite8-nitro/` (`fresh3-s1/`, `nitro-preact-s1/`, `bench/run-spike.ts`)  
> **Benchmark Results:** `results/spikes/fresh3-vite8-nitro/summary.json`  
> **Wave F2 Baseline:** `results/subsystems/wave2/summary.json` (`extended/subsystems/wave2/REPORT.md`)

---

## 1. Executive Summary & Recommendation

| Track / Target | Recommendation | Rationale |
|---|---|---|
| **`@frsh/fresh@3.0.0-alpha.202610031718`** (for `@netscript/fresh`) | **WAIT** | Cuts image size **-60.3%** (`175.88` vs `443.10 MB`), peak RAM **-68.4%** (`188.90` vs `598.10 MiB`), cold start **2.03×** (`343.11` vs `695.96 ms`), client JS gzip **-28.7%** (`26.42` vs `37.08 KB`), and clean build time **21.45×** (`1.01 s` vs `21.56 s`). However, the alpha breaks `@netscript/fresh` (`App.post()` removed, `RouteConfig` removed, async `page(ctx)` removed, `IS_BROWSER` removed, `handler` -> `handlers`, `render()` replaces DOM instead of `hydrate()`, no built-in streaming SSR) and `preact@11.2.0` breaks `@netscript/fresh-ui` JSX typings (`17` `deno check` errors). |
| **`vite@8.4.1` (Rolldown) + `nitro@3.0.261103-rc`** (for **Epic #823** Unified Single-Runtime) | **GO (Pilot)** | Production-viable right now on **both Deno 2.9.8 and Node 24.20**. Co-hosting Nitro v3 H3 API routes + Vite 8 Preact 11 SSR in one `.output/` yields **`966.90` SSR RPS** (**2.03×** Fresh 2/3), **`132.90 MiB`** peak RAM (**4.50×** lower than Fresh 2), **`100 / 100` Cold/Warm Lighthouse Perf**, **`20.12 KB`** gzip JS (`1` bundle), and **`9,244.09` RPS** (`1.32 ms` p50) across 3-hop in-process `serverFetch()` (**3.20×** over Deno HTTP loopback; **5.62×** on Node). |

---

## 2. Tested Stack & Execution Environment

- **Packages Tested:**
  - `@frsh/fresh@3.0.0-alpha.202610031718` (aliased as `fresh` per `@frsh/create-app`)
  - `vite@8.4.1` (Rolldown bundler + Oxc JSX transform)
  - `nitro@3.0.261103-rc` (overriding `@frsh/fresh`'s `^3.0.260903-beta` dependency; verified via `/app/.output/nitro.json` in both Deno and Node containers)
  - `preact@11.2.0`, `@preact/signals@2.11.4`, `preact-render-to-string@6.8.3`
  - `tailwindcss@4.3.5` + `@tailwindcss/vite@4.3.5` + copied `@netscript/fresh-ui` `studio-utility` theme & S1 components (`Badge`, `Breadcrumb`, `Button`, `Card`, `IconButton`, `Input`, `Label`, `PageHeader`, `SidebarShell`, `SidebarToggle`, `ThemeToggle`)
- **Runtimes & DinD Isolation:**
  - Deno `2.9.8` (`denoland/deno:2.9.8`) and Node `24.20.0` (`node:24-slim`)
  - Executed sequentially inside `framework-bench-dind` (`with-bench-lock.sh`) matching Wave F2 Track S1 hardware constraints:
    - App containers: `--cpus=1.0 --cpuset-cpus=2 --memory=4g --memory-swap=4g --ulimit nofile=65536:65536`
    - Lighthouse container: `chirper-wave2-lighthouse:latest` (Chromium 156) with `--cpus=2.0 --cpuset-cpus=3,11 --memory=2g --memory-swap=2g --shm-size=1g`

---

## 3. Clean Build Performance (Vite 7 vs. Vite 8 + Rolldown, 1 vCPU Pinned)

Each workspace ran 3 consecutive clean builds inside DinD (`--cpus=1.0 --cpuset-cpus=2`) after clearing `.output/`, `.fresh/`, `node_modules/.nitro/`, and `_fresh/`:

| Target | Bundler / Runtime | Trial 1 (`ms`) | Trial 2 (`ms`) | Trial 3 (`ms`) | Median (`p50 ms`) | Speedup vs. Fresh 2 |
|---|---|---:|---:|---:|---:|---:|
| `fresh2-vite7-deno` (`netscript-s1`) | Vite `7.3.8` / Rollup (`Deno 2.9.8`) | 21,556.97 | 20,892.79 | 22,282.75 | **21,556.97** | `1.00×` (baseline) |
| `fresh3-vite8-deno` | Vite `8.4.1` / Rolldown (`Deno 2.9.8`) | 1,269.81 | 949.01 | 1,005.01 | **1,005.01** | **21.45×** (`-95.3%`) |
| `fresh3-vite8-node` | Vite `8.4.1` / Rolldown (`Node 24.20`) | 1,258.92 | 980.06 | 970.17 | **980.06** | **22.00×** (`-95.5%`) |
| `nitro-preact-vite8-deno` | Vite `8.4.1` / Rolldown (`Deno 2.9.8`) | 1,136.00 | 756.55 | 1,216.30 | **1,136.00** | **18.98×** (`-94.7%`) |
| `nitro-preact-vite8-node` | Vite `8.4.1` / Rolldown (`Node 24.20`) | 1,014.47 | 898.66 | 958.94 | **958.94** | **22.48×** (`-95.6%`) |

**Bundle output breakdown (local production builds):**
- **`fresh3-s1/.output/`:** `508 KB` unpacked (`263 KB` server across `25` files + `245 KB` public assets: `74.75 KB` raw / `27.11 KB` gzip JS across `12` emitted chunks, of which `10` load on `/`, plus `461.16 KB` raw / `69.17 KB` gzip Tailwind 4 + Fresh UI CSS).
- **`nitro-preact-s1/.output/`:** `382 KB` unpacked (`211 KB` server across `20` files + `171 KB` public assets: `60.25 KB` raw / `20.12 KB` gzip JS in **`1`** bundle + `445.85 KB` raw / `67.28 KB` gzip CSS).
- Neither target requires `node_modules/` in the production container image (`COPY --from=builder /app/.output /app/.output` only).

---

## 4. Before vs. After Track S1 Benchmarks

All 4 spike targets passed `100%` of Track S1 functional and browser assertions (`ssrCheck`, `detail200`, `detail404`, `shellBeforeDeferred`, `filterPassed: 50 -> 10 -> 50`, `eventsConnected`, zero `ssrLoad` errors).

### 4.1 Server SSR, Streaming, Cold Start, JS Payload & Footprint

| Target (`stack-variant`) | SSR RPS (`c=16`, `p50 / p99 ms`) | Stream TTFC / Total (`delayMs=150`) | Cold Start min / p50 / p95 / max (`ms`) | DOM Nodes | Client JS Raw / Gzip (`KB`, bundles) | Hydration (`ms`) | Live SSE DOM p50 / p99 (`ms`) | App Img (`MB`) | Idle / Peak RAM (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`fresh3-deno-s1`** *(Spike)* | 475.46 (`31.84 / 89.50`) | 7.12 / 156.15 | 310.75 / 343.11 / 563.41 / 574.06 | 589 | 73.67 / 26.42 (`10`) | 581 | 24.10 / 45.44 | 175.88 | 18.51 / 188.90 |
| **`fresh3-node-s1`** *(Spike)* | 472.10 (`29.79 / 98.48`) | 8.50 / 156.40 | 306.43 / 330.02 / 336.41 / 337.70 | 589 | 73.67 / 26.42 (`10`) | 548 | 25.06 / 50.32 | 231.49 | 18.65 / 269.10 |
| **`nitro-preact-deno-s1`** *(Spike, #823)* | 966.90 (`14.84 / 44.21`) | 9.56 / 154.47 | 319.03 / 330.27 / 436.59 / 458.32 | 584 | 60.25 / 20.12 (`1`) | 631 | 32.89 / 44.45 | 175.76 | 17.33 / 132.90 |
| **`nitro-preact-node-s1`** *(Spike, #823)* | 928.83 (`14.21 / 46.01`) | 3.83 / 152.52 | 326.31 / 359.51 / 658.61 / 728.08 | 584 | 60.25 / 20.12 (`1`) | 550 | 26.79 / 49.44 | 231.38 | 17.95 / 193.40 |
| `netscript-s1` *(Wave F2 Fresh 2)* | 476.51 (`33.74 / 85.13`) | 5.71 / 155.03 | 650.90 / 695.96 / 894.55 / 940.54 | 579 | 103.38 / 37.08 (`12`) | 740 | 21.52 / **32.85** | 443.10 | — / 598.10 |
| `nextjs-s1` *(Wave F2)* | 104.08 (`147.33 / 323.16`) | 6.37 / 156.87 | 533.84 / 551.50 / 624.88 / 626.78 | 289 | 449.98 / 134.39 (`6`) | 1119 | 41.64 / 75.26 | 270.06 | — / 125.80 |
| `rails-s1` *(Wave F2)* | 2072.11 (`6.79 / 23.27`) | 4.70 / 155.11 | 1786.58 / 1805.12 / 2087.76 / 2128.47 | 175 | 1.24 / 0.58 (`1`) | **402** | 25.13 / 51.43 | 563.13 | — / 175.50 |
| `dotnet-blazor-s1` *(Wave F2)* | 1224.70 (`11.51 / 31.24`) | 11.62 / 162.91 | 557.91 / 624.39 / 713.85 / 735.80 | 177 | 184.19 / 51.65 (`2`) | 647 | **20.22** / 35.67 | 224.16 | — / 67.39 |
| `laravel-rust-s1` *(Wave F2)* | **10319.91** (`1.51 / 4.29`) | **1.51** / **152.12** | **162.94 / 180.80 / 236.96 / 246.60** | 175 | **1.17 / 0.55** (`1`) | 453 | 22.59 / 39.25 | **103.42** | — / **7.55** |

### 4.2 Containerized Chromium 156 Lighthouse (`5` Cold + `5` Warm Runs, Median)

| Target | Cold Perf / A11y / BP / SEO | Cold FCP / LCP (`ms`) | Warm Perf / A11y / BP / SEO | Warm FCP / LCP (`ms`) | Cold & Warm TBT / CLS |
|---|---|---:|---|---:|---:|
| **`fresh3-deno-s1`** *(Spike)* | 99 / 99 / 79 / 100 | 805.41 / 805.41 | **100** / 99 / 79 / 100 | 245.10 / 259.83 | `0` / `0` |
| **`fresh3-node-s1`** *(Spike)* | 99 / 99 / 79 / 100 | 804.70 / 804.70 | **100** / 99 / 79 / 100 | 254.48 / 262.98 | `0` / `0` |
| **`nitro-preact-deno-s1`** *(Spike)* | **100** / 99 / 79 / 100 | 687.37 / 687.37 | **100** / 99 / 79 / 100 | 261.97 / 261.97 | `0` / `0` |
| **`nitro-preact-node-s1`** *(Spike)* | **100** / 99 / 79 / 100 | 685.68 / 690.31 | **100** / 99 / 79 / 100 | 237.71 / 243.22 | `0` / `0` |
| `netscript-s1` *(Wave F2 Fresh 2)* | 99 / 99 / 79 / 100 | 743.65 / 843.65 | **100** / 99 / 79 / 100 | 263.30 / 269.72 | `0` / `0` |
| `nextjs-s1` *(Wave F2)* | **100** / 100 / 79 / 100 | 213.35 / 471.59 | **100** / 100 / 79 / 100 | **184.78** / 211.83 | `0` / `0` |
| `rails-s1` *(Wave F2)* | **100** / 100 / 79 / 100 | **204.83** / **254.76** | **100** / 100 / 79 / 100 | 195.11 / **202.17** | `0` / `0` |
| `dotnet-blazor-s1` *(Wave F2)* | **100** / 100 / 61 / 100 | 431.55 / 541.17 | **100** / 100 / 61 / 100 | 284.48 / 366.73 | `0` / `0` |
| `laravel-rust-s1` *(Wave F2)* | **100** / 100 / 79 / 100 | 263.68 / 263.68 | **100** / 100 / 79 / 100 | 196.26 / 204.48 | `0` / `0` |

### 4.3 Key Performance Insights

1. **Why RAM dropped `-68.4%` (`598.10` -> `188.90 MiB`) and Image Size dropped `-60.3%` (`443.10` -> `175.88 MB`):**
   Wave F2 `netscript-s1` copied the Deno workspace, `@netscript/fresh`, `contracts/`, and `plugins/` into the runtime container (`Dockerfile.s1`) and served unbundled Fresh 2 routes via `deno serve`. Fresh 3 + Nitro v3 compiles both SSR and server routing into `.output/` (`508 KB` total) with zero `node_modules` at runtime, slashing image size to `175.88 MB` (just the `denoland/deno:2.9.8` base + `.output/`), idle RAM to `18.51 MiB`, peak RAM to `188.90 MiB`, and cold start p50 to `343.11 ms` (`2.03×` faster than Fresh 2's `695.96 ms`).
2. **Why Fresh 3 SSR throughput stayed flat (`475.46` RPS) while raw Nitro v3 + Preact 11 hit `966.90` RPS:**
   Inspecting `@frsh/fresh`'s `dist/server/render.js` and `dist/server/handler.js` explains the 2× gap:
   - Fresh 3 performs **two** `renderToString()` passes per page (Pass 1 renders the page with `options.vnode` / `__b` / `__r` / `diffed` hooks wrapping `<Head>`, `<Partial>`, signals, and allocating `new Error()` call sites for event props; Pass 2 renders `_app.tsx` around a sentinel), plus `devalue.uneval` serialization and async `islandsMap` `?assets=client` resolution on every request.
   - `nitro-preact-s1` renders `<SidebarShell>` + page in one `renderToString()` call (even after an internal `await serverFetch('/api/chirps')`), reaching **`966.90` RPS** (`14.84 ms` p50) at **`132.90 MiB`** peak RAM (`4.50×` lower than Fresh 2) and achieving **`100` Cold Lighthouse Perf** (`687.37 ms` Cold LCP vs `805.41 ms` in Fresh 3 due to shipping `1` JS bundle of `20.12 KB` gzip instead of `10` modulepreloaded island chunks of `26.42 KB` gzip).
3. **Deno 2.9.8 vs. Node 24.20 Runtime Comparison:**
   Running the exact same Vite 8 + Nitro v3 architecture on **Deno 2.9.8 beat Node 24.20** across image size (`175.88` vs `231.49 MB`), peak RAM (`188.90` vs `269.10 MiB` on Fresh 3; `132.90` vs `193.40 MiB` on Nitro+Preact), and SSR throughput (`475.46` vs `472.10` Fresh 3; `966.90` vs `928.83` Nitro+Preact). Node only showed a slight edge in client hydration timing (`548` vs `581 ms`) and warm LCP on `nitro-preact` (`243.22` vs `261.97 ms`).

---

## 5. Unified Single-Runtime (`Epic #823`) Findings

### 5.1 Nitro v3 In-Process `serverFetch()` vs. HTTP Loopback (`c=16`, 3s, 3 Parallel Hops)

In `nitro-preact-s1`, Nitro v3 hosts H3 API routes (`/api/chirps`, `/api/author/:id/stats`, `/api/notifications/unread`) alongside the Vite 8 SSR service inside a single `.output/server/index.mjs`. Both SSR (`GET /`, `GET /chirps/:id`) and `/api/bff-in-process` dispatch directly via `serverFetch()` from `"nitro"` (`globalThis.__nitro__.default.fetch(req)`), bypassing TCP sockets completely:

| Variant | Dispatch Mode (`3` parallel hops) | RPS (`c=16`) | `p50` (`ms`) | `p99` (`ms`) | Errors | Speedup vs. Loopback |
|---|---|---:|---:|---:|---:|---:|
| **`nitro-preact-deno-s1`** | `serverFetch()` in-process | **9,244.09** | **1.32** | **6.88** | 0 | **3.20×** |
| `nitro-preact-deno-s1` | HTTP loopback (`127.0.0.1:8000`) | 2,887.19 | 4.80 | 17.17 | 0 | `1.00×` |
| **`nitro-preact-node-s1`** | `serverFetch()` in-process | **6,469.42** | **1.83** | **12.20** | 0 | **5.62×** |
| `nitro-preact-node-s1` | HTTP loopback (`127.0.0.1:8000`) | 1,151.68 | 10.77 | 70.86 | 0 | `1.00×` |

*(Note: Wave F2 `netscript-s2-in-process` scored `479.46` RPS / `29.45 ms` p50 because `@netscript/service` executes Zod validation and KV cache hooks per hop; Nitro `serverFetch` omits Zod validation here and measures the pure in-process router + H3 dispatch ceiling.)*

### 5.2 Nitro v3 Preset & Config Behavior

- **Auto-detection & Presets:** Under Deno (`NITRO_PRESET=deno`), Nitro selects `deno-server` (`srvx/deno` + `crossws/adapters/deno`, `exportConditions: ["deno"]`, generates `.output/deno.json` with `deno run -A ./server/index.mjs`, externalizes `https://` and `node:*`). Under Node (`NITRO_PRESET=node-server`), Nitro selects `node-server` (`srvx/node` + `crossws/adapters/node`).
- **Co-hosting SSR + API (`Epic #823`):** Fresh 3's `fresh()` plugin passes `nitro({ experimental: { vite: { assetsImport: true } } })` with Nitro's default `serverDir: false`. Setting `nitro: { serverDir: "server" }` in `vite.config.ts` lets Nitro scan `server/api/` and `server/routes/` while Fresh 3's (or custom Preact) Vite `ssr` environment acts as the fallback `ssr-renderer` (`fetchService("ssr", event.req)`).

---

## 6. Deno 2.9.8 vs. Node 24 Compatibility Gaps & DX Audit

1. **Deno `minimumDependencyAge` (24h gate):** `vite@8.4.1` and `nitro@3.0.261103-rc` fail `deno install` / `deno check` with `error: Could not find npm package ... newer than the specified minimum dependency date` unless `--minimum-dependency-age=0` is passed.
2. **Deno `deno.json` `"imports"` ignored by Vite 8 / Rolldown:** `@frsh/fresh` codegen emits bare `"fresh/internal/server"`, `"fresh/internal/client"`, `"fresh/signals"`, `"fresh/events"`, `"fresh/errors"`, and `"fresh/types"` specifiers. A pure `deno.json` import map without `package.json` fails Rolldown with `[UNRESOLVED_ENTRY]`. Workarounds: use `package.json` `"fresh": "npm:@frsh/fresh@..."` (creates `node_modules/fresh`), OR configure `resolve.alias` for `/^fresh(\/.*)?$/` -> `@frsh/fresh$1` in `vite.config.ts`.
3. **Nitro prerelease semver nesting:** `@frsh/fresh@3.0.0-alpha.202610031718` depends on `"nitro": "^3.0.260903-beta"`. Because Nitro v3 uses date-encoded patch versions (`3.0.YYMMDD`), `^3.0.260903-beta` does **not** match `3.0.261103-rc`. Without `"nitro": "3.0.261103-rc"` + `"overrides"` in `package.json`, `npm` nests an older Nitro copy under `@frsh/fresh/node_modules/nitro`.
4. **Deno `req.signal` legacy abort warning on SSE:** Calling `req.signal.addEventListener("abort", ...)` under Deno's `srvx/deno` triggers `Deno.serve: request.signal aborts on successful responses (legacy behavior)` unless `--unstable-no-legacy-abort` is passed.
5. **Deno `deno check` vs. `.fresh/tsconfig.json` `rootDirs` + Preact 11:**
   - Positive: `deno check --minimum-dependency-age=0 routes/chirps/[id].tsx` **successfully resolved** `./$[id].ts` via `tsconfig.json` `extends: "./.fresh/tsconfig.json"` (`rootDirs: ["..", "./types"]`).
   - Breaking: `preact@11.2.0` (`preact/src/index.d.ts`) moved `HTMLAttributes`, `AnchorHTMLAttributes`, `ButtonHTMLAttributes`, `InputHTMLAttributes`, `HTMLInputTypeAttribute`, and `LabelHTMLAttributes` out of the `JSX` (`JSXInternal`) namespace to top-level `'preact'` exports and tightened ARIA `role` on `<a>`. That produced **17 TypeScript errors** across our copied `@netscript/fresh-ui` components (`badge.tsx`, `breadcrumb.tsx`, `button.tsx`, `card.tsx`, `icon-button.tsx`, `input.tsx`, `label.tsx`, `page-header.tsx`, `sidebar-shell.tsx`).
6. **Tailwind CSS v4 + `@netscript/fresh-ui` CSS:** `@tailwindcss/vite@^4.3.5` compiled all `tokens.css`, `theme-bridge.css`, `layouts.css`, `ui/*.css`, `design.css`, and `workspace.css` cleanly inside Vite 8 / Rolldown on both Deno and Node (`~300–450 ms`), with zero visual or accessibility regressions (`99` A11y).
7. **Notice on `client/islands.js` hydration:** Fresh 3 alpha explicitly notes (`dist/client/islands.js:33`): *"Limitation of this v1: uses `render`, not `hydrate` — the SSR HTML is replaced rather than re-used."*

---

## 7. API Breaking Surface vs. Fresh 2 (`@netscript/fresh`)

Audited against `/home/agent/projects/netscript/repo/packages/fresh/`:

| Fresh 2 Symbol / Pattern (`@netscript/fresh`) | Fresh 3 Status (`@frsh/fresh@3.0.0-alpha.202610031718`) | Migration Impact on `@netscript/fresh` |
|---|---|---|
| `App`, `new App(config)`, `app.fsRoutes()`, `app.post()`, `staticFiles` (`fresh`) | **Breaking:** `App` only has `.use(middleware)`. `FreshConfig`, `staticFiles`, `.fsRoutes()`, and `.post()` are removed. | `defineFreshApp` (`define-fresh-app.ts`) & `registerQueryCacheInvalidationRoute` (`app.post(...)` in `query-cache-invalidation.ts`) break and must move API routes to Nitro (`server/routes/` or H3). |
| `Middleware` (`fresh`) | **Moved:** moved to `fresh/types` (`MiddlewareFn` / `Middleware`). | Update imports in `server/mod.ts`, `fresh-app-telemetry.ts`, `define-fresh-app.ts`. |
| `HttpError` (`fresh`) | **Moved:** moved to `fresh/errors`. | Update `src/diagnostics/error/extract.ts`. |
| `RouteConfig` (`fresh`) | **Removed:** `skipAppWrapper` / `skipInheritedLayouts` do not exist. | Breaks `definePartial` (`src/application/builders/define-partial.tsx`). |
| `IS_BROWSER` (`fresh/runtime`) | **Removed:** `fresh/runtime` exports only `Head`, `HeadContext`, `navigating`, `Partial`. | Replace with `typeof document !== "undefined"` in `src/application/defer/DeferIsland.tsx`. |
| `createDefine()`, `page(data)`, `export const handler`, async `page(ctx)` | **Breaking:** replaced by generated `./$<route>.ts` helpers (`handler`, `page`, `layout`, `app`, `middleware`); `handlers` is plural; handlers return `{ data }`; pages are synchronous `VNode` functions. | Breaks `definePage().build()` (`src/application/builders/define-page/builder/mod.tsx`, which returns async `page(ctx)` + singular `handler`) and `createNetScriptVitePlugin` (`src/application/vite/vite.ts` route-binding rewrites). |
| `@fresh/plugin-vite` (`islandSpecifiers`, `ignore`) | **Replaced:** `fresh/vite` (`FreshPluginOptions` only accepts `{ fs?, writeFile? }`) bundles `nitro()` + `prefresh()` internally. | `vite.ts` (`createNetScriptVitePlugin`) must coordinate with Nitro's Vite environments (`ssr`, `client`, `nitro`) instead of Fresh 2's `_fresh/server.js`. |
| Streaming SSR (`preact-render-to-string/stream` in `server/stream.ts`) | **Not built into Fresh 3:** `renderPage` uses sync `renderToString`. | Works when explicitly returning `new Response(renderToReadableStream(...))` from a route handler (`lib/defer.tsx` proved `7.12 ms` TTFC on Deno, `3.83–8.50 ms` on Node). |
| `Partial` & `Head` (`fresh/runtime`), `(_islands)/` | **Preserved** (`Partial`, `Head`, `f-client-nav`, `(_islands)/` all work). | Compatible. |
