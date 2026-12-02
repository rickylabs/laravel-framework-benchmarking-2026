# Phase F: Isolated Subsystem & Frontend Benchmark Roadmap

> **Relationship to Phase E:** Phase E measures end-to-end 11-feature PostgreSQL 18 enterprise correctness, SLO capacity (`p99 < 100 ms`), whole-deployment footprint, and warm/cold AI economics under realistic multi-replica traffic. **Phase F** isolates individual subsystems — frontend SSR/hydration, service consumers, sagas, queues across Deno KV / Garnet / Redis, background & polyglot workers, triggers/watchers, live streaming, auth seams, ORM hot paths, serialization, OTLP cost, MCP/AI, and lifecycle ops — so raw subsystem tradeoffs stay visible alongside end-to-end results.

---

## Common Measurement Standards

- **Hardware Isolation (`framework-bench-dind`):** Single-container isolated subsystems run pinned to `--cpus=1.0 --cpuset-cpus=2` (SMT sibling idle) with external k6 (`cpuset=6,7`) and proxy/browser (`cpuset=3,11`), Docker `--ulimit nofile=65536:65536`, zero swap. Sidecars/DBs pin to `cpuset=4,5,12,13` and count explicitly in whole-deployment RAM/image totals.
- **Browser Automation & Lighthouse:** Headless Chromium / Playwright / Lighthouse execute **inside a pinned Docker container** on `framework-bench-dind` (never blocked by host Ubuntu AppArmor restrictions). Every score reports median of `5` runs on cold & warm cache.
- **Metric Triad on Every Track:** (1) Throughput & Latency (`RPS`, `p50 / p95 / p99`, tail under saturation), (2) Resource & Footprint (`steady / peak MiB`, container `MB`, CPU%), and (3) Capability & Code Cost (`technique coverage`, 3-bucket LOC split, `type safety`, `non-native additives`).
- **Baseline Fairness:** Where NetScript ships first-party packages (e.g., `@netscript/fresh`, `@netscript/queue`, `@netscript/plugin-sagas`, `@netscript/plugin-streams`), competitors run both their idiomatic first-party primitive and, where missing natively, their canonical ecosystem package (explicitly labeled as additive).
- **NetScript CLI & MCP Requirement:** Every NetScript isolated subsystem app (`S1–S13`), warm/cold AI trial (`H2`), and verification workflow uses **NetScript CLI** (`deno run -A jsr:@netscript/cli@0.0.10` / `netscript`) for scaffolding, DB/plugin generation, compilation, and diagnostics, alongside **NetScript MCP** (`netscript agent mcp --project-root <dir>`) for guided discovery (`find_guidance`, `find_export`, `list_commands`, `inspect_workspace`).
- **Three-Bucket LOC Standard:** Because CLI scaffolding (`netscript init`, `service add`, `contract add`, `db add/generate`, `plugin install`, `ui:init`, `ui:add`, `generate`, and competitor CLIs such as `encore app create`, `laravel new`, `nest new`, `rails new`, `dotnet new`) reduces human-written logic while increasing committed scaffold files, every Phase E (`H1`/`H2`) and Phase F (`Waves F1–F3`) code-size measurement reports all three non-blank, non-comment SLOC buckets:
  1. **`handDeltaSloc`** (headline DX metric): lines authored or modified on top of unmodified official CLI scaffold output, computed via line diff against a pre-edit `scaffold-baseline.json` snapshot (equals full authored SLOC when `scaffoldingMode === "standalone-packages"`).
  2. **`cliScaffoldedSloc`**: unmodified editable files/lines emitted by official first-party framework CLIs (tracked visibly because scaffolded files still add maintenance & AI context footprint).
  3. **`generatedAndLocksSloc`**: non-edited codegen outputs and lockfiles (`prisma/.generated/`, `generated-client/`, `openapi.json`, `encore.gen/`, `tokens.json`, lockfiles).
  - **Mandate:** **Phase E H2 greenfield AI trials** and **Phase F Waves F2 (`S1`/`S2`) & F3 (`S3`/`S6`/`S8`)** must scaffold CLI-first and capture `scaffold-baseline.json` before edits; Wave F1 single-subsystem micro-harnesses record `scaffoldingMode: "standalone-packages"` alongside NetScript CLI + MCP logs.

---

## Core Isolated Tracks (S1–S8)

### S1 — Frontend SSR, Hydration & Browser Performance
- **Focus:** `@netscript/fresh` (`Fresh 2.3.3` + Preact islands, `QueryIsland`, `DeferPage`, `StreamDB`) + `@netscript/fresh-ui` (`L0` tokens / components) vs. **Next.js 16 App Router** (RSC + Suspense), **Rails 8** (ERB + Hotwire Turbo/Stimulus), **Laravel PHP 13** (Blade / Livewire / Inertia), **Laravel Rust 0.1.x** (Inertia v3 + MiniJinja), **.NET 9** (Blazor SSR / Interactive Server), and **Django 5.2** (Templates + HTMX).
- **Metrics:**
  - Server SSR throughput (`RPS`, `TTFB p50/p99`) on a non-trivial dynamic feed + filter + detail page
  - Container HTTP cold-start latency (`30` trials) & container disk + RAM footprint
  - Containerized Lighthouse scores (`Performance`, `Accessibility`, `Best Practices`, `SEO`) + Core Web Vitals (`FCP`, `LCP`, `INP`, `TBT`, `CLS`)
  - Client JS bundle KB (raw & gzip/brotli), island/component hydration time (`ms`), and DOM node count
  - Dynamic/complex fragment & route cache hit rate + stale-while-revalidate invalidation time
  - Streaming HTML & partial/chunked delivery time-to-first-chunk (`DeferPage` vs RSC `Suspense` vs Turbo Frames)
  - Live UI stream throughput & browser update latency (`StreamDB` / SSE driving live table/feed updates at `100–500` events/s)
  - Typed route/param compile safety, layered layout composition (`_app` / `_layout` nesting depth), and total UI + route `SLOC`.

### S2 — Frontend Service Consumers & Typed Data Layer
- **Focus:** `@netscript/sdk/client` + `@netscript/sdk/query` + `@netscript/sdk/collections` + `@netscript/sdk/in-process` (`AsyncLocalStorage` zero-hop BFF) vs. **Encore.ts** (`encore gen client`), **Next.js / NestJS** (`tRPC`, `openapi-fetch` + TanStack Query), **Laravel Rust** (`Inertia` typed props / `reqwest`), and **.NET 9** (`Kiota` typed client).
- **Metrics:**
  - Client consumer `SLOC` (including type/contract boilerplate)
  - Query cache hit ratio, tag/mutation invalidation latency, and optimistic/deduplicated request fan-out
  - Multi-endpoint query composition cost (`feed + author stats + unread notifications` BFF aggregation)
  - End-to-end compile-time type propagation + runtime input/output Zod validation overhead (`us/req`)
  - Credential, CSRF, RBAC, and W3C `traceparent` header forwarding fidelity
  - Zero-hop `in-process` BFF speedup vs HTTP loopback on identical contract handlers.

### S3 — State Machines & Durable Workflows (Sagas)
- **Focus:** `@netscript/plugin-sagas` (`defineSaga` + `createSagaRuntime` + PG command store) vs. **Encore.ts + Temporal** (`@temporalio/*`), **Laravel Rust** (`laravel::workflow`), **.NET 9** (MassTransit / Wolverine), **Java Spring** (Temporal Java SDK), and **NestJS** (hand-rolled state machine).
- **Metrics:**
  - State transitions/sec & workflow completion rate (`100` concurrent `3-step` workflows and `1,000`-workflow burst)
  - Happy-path vs. multi-step compensation latency (`p50 / p95 / p99 ms`)
  - Mid-flight worker `kill -9` crash recovery time, orphaned-step duplication count (`0` required), and state persistence guarantees
  - Whole-deployment RAM & image overhead including workflow engine sidecars (`Temporal` vs PG-backed native vs Rust)
  - Hand-authored orchestration + rollback `SLOC`.

### S4 — Event-Driven & Queue Backends *(NetScript 3-Backend Showcase)*
- **Focus:** Explicitly evaluate all **three** `@netscript/queue` + `@netscript/kv` production backends side by side against competitor job systems:
  1. **NetScript — Deno KV backend** (embedded zero-sidecar SQLite/WAL persistence)
  2. **NetScript — Microsoft Garnet backend** (`ghcr.io/microsoft/garnet`, multi-threaded RESP3 server)
  3. **NetScript — Redis 7 backend** (`redis:7-alpine`)
  - **Competitors:** Encore `PubSub` (NSQ), Laravel Rust (`#[job]` PG vs Redis), NestJS (`BullMQ` Redis), Laravel PHP (`Horizon`), Rails (`Solid Queue` & `Sidekiq`), Django (`Celery`), .NET (`MassTransit` / `Channel<T>`), Java (`Spring AMQP` RabbitMQ).
- **Metrics:**
  - Max ingestion RPS (`HTTP -> enqueue`, `p99 < 100 ms`), worker drain/completion RPS (zero-I/O & `5 ms` simulated DB/HTTP I/O)
  - End-to-end enqueue-to-processed latency (`p50 / p95 / p99`) under mixed read/write contention
  - Poison-message backoff accuracy, dead-letter queue (`DLQ`) isolation & replay throughput
  - Hard-kill (`kill -9`) visibility-lease recovery time & zero-loss / duplicate audit count
  - Queue backend + worker RAM footprint (`MiB` idle & peak).

### S5 — Background & Compute Workers (CPU + I/O + Polyglot)
- **Focus:** Optimized NetScript `plugins/workers` (**multi-isolate cluster pooling** + native/FFI polyglot bindings — measuring real gains relevant to `#2738`) vs. **Go (`beego-go` / goroutine worker pool)**, **.NET 9 (`BackgroundService` + `Channel<T>`)**, **Java 21 (Virtual Threads & ExecutorService)**, **Laravel Rust (`tokio` worker pool)**, **Encore.ts (`worker_pooling`)**, **NestJS (`worker_threads` + BullMQ)**, **Rails (`Sidekiq`)**, **Laravel PHP (`Horizon` + FrankenPHP)**, and **Django (`Celery`)**.
- **Scope & Framing:** Expect compiled Go, .NET 9, Java 21, and Rust to set the raw CPU ceiling; the decisive JS/dynamic comparison tests optimized NetScript multi-isolate workers against Node/NestJS/Encore, Laravel Rust, Rails, PHP, and Django.
- **Metrics:**
  - Mixed CPU-bound (`bcrypt/Argon2/JSON transform`) + I/O-bound fan-out (`c = 1, 8, 32, 128`) throughput & event-loop blocking (`HTTP /up` p99 tail on the main thread while workers saturate)
  - Worker spawn/cold-start latency (`ms`), IPC serialization cost (`100 B` vs `64 KB` messages), memory per isolate/worker, and polyglot native worker overhead vs raw Deno isolates.

### S6 — Webhooks, File Watchers & Triggers
- **Focus:** `@netscript/plugin-triggers`, `@netscript/watchers`, and `@netscript/cron` vs. **Encore** (`CronJob` + HTTP webhook handlers), **Laravel Rust** (`#[schedule]` + `#[listener]`), **NestJS** (`@nestjs/schedule` + guards), **.NET 9** (`IHostedService` + `PeriodicTimer` + `FileSystemWatcher`), and **Java Spring** (`@Scheduled` + Quartz).
- **Metrics:**
  - Inbound HMAC-SHA256 webhook verification + idempotency dedupe + durable `202 Accepted` queue handoff (`RPS`, `p50/p99`)
  - Replay-window rejection correctness (`stale timestamp` / `bad signature` / `duplicate delivery ID`)
  - File-watcher burst absorption (`1,000` rapid file mutations in temp workspace: event-to-handler `p50/p99` ms, debouncing/coalescing ratio, missed-event count)
  - Scheduled cron firing jitter (`ms`) under `80%+` CPU load and distributed singleton locking (2-replica `1`-exec guarantee).

### S7 — Live Streaming & Real-Time Channels
- **Focus:** `@netscript/plugin-streams` (`withStreamProxy` SSE + Redis/Garnet/memory pubsub + per-batch auth) vs. **Encore** (`api.streamOut` WebSockets), **Laravel Rust** (`Reverb` WS + `EventStream` SSE), **.NET 9** (`SignalR` Hubs + SSE), **Java Spring** (`WebFlux` SSE / STOMP), **NestJS** (Socket.IO / SSE), and **Rails 8** (`Solid Cable` / `Action Cable`).
- **Metrics:**
  - Technique matrix (`SSE`, `WebSockets`, `HTTP/2 multiplexing`, `Last-Event-ID` offset replay, backpressure handling, per-batch revocation)
  - Fan-out scaling at `100`, `1,000`, and `5,000` concurrent connected clients (1-vCPU broker): publish-to-client delivery latency (`p50/p99`), sustained broadcast events/sec, and `MiB RAM per 1,000 idle sockets`
  - Admission vs. mid-stream revocation latency (`ms` until stream terminates after token revocation) & CSRF/Origin enforcement.

### S8 — Auth & Security Seams
- **Focus:** `@netscript/service/auth` + `@netscript/plugin-auth` (`kv-oauth`, `better-auth`, `workos`) + `@netscript/directory-ldap` vs. **Java Spring Security**, **.NET ASP.NET Core Identity**, **Encore `authHandler` + `Gateway`**, **Laravel Rust guards/`#[policy]`**, **NestJS Passport**, **Rails 8 auth/Pundit**, and **Django/DRF**.
- **Metrics:**
  - Per-request AuthN + AuthZ latency overhead (`us/req`: bearer token HMAC/JWT vs session DB/Redis vs OAuth introspection)
  - Internal security hops cleanly counted (gateway -> middleware -> policy -> downstream S2S / queue / stream)
  - Technique & composition matrix (`OAuth2/OIDC`, `PKCE`, `Passkeys/WebAuthn`, `RBAC/ABAC`, `LDAP`, token revocation propagation across HTTP/oRPC/SSE/`in-process` BFF/queues)
  - Cold vs warm revocation enforcement latency and failed-auth rejection throughput (`401`/`403` without DB/pool starvation).

---

## Proposed Additional Subsystem Tracks (S9–S13)

### S9 — Database & ORM Hot-Path Matrix (MySQL 8.4 & PG 18)
- **Why add it:** Phase D2 revealed that `NestJS + TypeORM` beat `NetScript + Prisma 7` (`40.96 -> 19.96 ms` p99 `@1,142` MySQL RPS) and `NetScript + Prisma 7` beat `Next.js + Prisma 7` `2.1x`, while `NetScript + Prisma PG` beat `Encore SQLDatabase` `2.06x`. Isolating query primitives pinpoints ORM marshalling vs SQL driver costs (`issue #2736`).
- **Workload:** Single-row PK lookup, 50-row join + `COUNT(*)` pagination, `100`-row bulk insert (`COPY`/multi-row), JSONB filter + index scan, and hot-row `SELECT ... FOR UPDATE` contention across NetScript Prisma MySQL/PG, TypeORM, Drizzle, raw `mysql2`/`pg`, SQLx, EF Core 9, JPA, Eloquent, and ActiveRecord.

### S10 — Contract Validation, Serialization & Codegen Overhead
- **Why add it:** Measures the exact CPU & memory cost of runtime schema validation (`Zod 4` + oRPC `wireRpc` — `issue #2738`) vs compile-time TS (`Encore`), reflection/decorators (`NestJS class-validator`, `Spring Jackson`), and zero-copy serde (`Rust serde_json`, `.NET System.Text.Json`) across `200 B`, `10 KB`, and `100 KB` nested JSON payloads, plus OpenAPI/client generation build time.

### S11 — Observability & OTLP Instrumentation Tax (`Off` vs. `On`)
- **Why add it:** Directly tests Phase E Counter-Risk #1: measure exact throughput and `p99` delta when distributed W3C `traceparent` + OTLP spans + structured JSON logs are switched from `OFF` to `100%` sampled across NetScript (`@netscript/telemetry` + `#2738`), Encore (compiled Rust runtime spans), Laravel Rust (`tracing-opentelemetry`), .NET OTel, Spring Micrometer/Actuator, and Node `@opentelemetry/sdk-node`.

### S12 — AI / Agentic Runtime & MCP Server Surface
- **Why add it:** Compare `@netscript/ai` (`createAgentLoop`, structured JSON schema retries, tool validation) + NetScript 26-tool MCP vs **Encore MCP**, **Vercel AI SDK**, **Spring AI**, and **Microsoft.Extensions.AI** on MCP protocol latency/payload size (`issue #2739`), tool-call validation throughput, streaming SSE token proxy efficiency, and warm-repo agent turn efficiency.

### S13 — Operational Lifecycle & Zero-Downtime Resilience
- **Why add it:** Complements `migrate-v2` by measuring 30-minute soak RSS drift (leak check), `SIGTERM` graceful shutdown drain (0 dropped inflight HTTP + outbox jobs), connection-pool exhaustion recovery after transient DB blackhole (`iptables`/`pause`), and cold local developer stack boot (`aspire` AppHost vs `encore run` vs Docker Compose).

---

## Recommended Execution Waves

1. **Finish Phase E.1c First (Core 3 Enterprise SLO + Footprint + `n=5` AI)** OR **Run Phase F Wave 1 in Parallel**:
   - **Wave F1 (Backends & Concurrency):** `S4` (Deno KV vs **Microsoft Garnet** vs Redis 7 queues), `S5` (Workers & Polyglot, isolating `#2738` gains), `S9` (ORM Matrix isolating `#2736`), `S7` (Live Streaming at `100–5,000` connections).
   - **Wave F2 (Frontend, Consumers & Security):** `S1` (Containerized Chromium/Lighthouse Fresh 2 vs Next.js/Rails/Laravel/Blazor), `S2` (SDK Consumers & BFF Cache), `S8` (Auth/RBAC/OIDC/Revocation seams).
   - **Wave F3 (Workflows, Triggers, OTLP & Ops):** `S3` (Sagas vs Temporal vs `laravel::workflow`), `S6` (Webhooks/Watchers/Cron), `S10`–`S13` (Validation/Serialization, OTLP Off-vs-On tax, AI/MCP, Soak & Graceful Drain).
