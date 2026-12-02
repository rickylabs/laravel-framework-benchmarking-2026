# Phase F Wave F1 — Symmetric 3-Bucket LOC Audit

> **Generated:** `2026-12-02T18:08:17.955Z` by `extended/subsystems/wave1/harness/analyze-loc.ts`
> **Methodological Standard:** Separates **`handDeltaSloc`** (human/agent authored code + scripts + config), **`cliScaffoldedSloc`** (unmodified CLI-generated boilerplate vs `scaffold-baseline.json`), and **`generatedAndLocksSloc`** (`.netscript/`, `.generated/`, `generated-client/`, `openapi.json`, `tokens.json`, lockfiles). Reports both **`fullWorkspace`** and **`activeApiScope`** (excluding untouched `apps/*-web/` default UI directories).

## 1. Full Workspace 3-Bucket LOC

| Stack | Tracks | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Notes |
|---|---|---|---:|---:|---:|---:|---|
| `netscript` | S4 (KV/Garnet/Redis/PG), S5 (Workers), S7 (Streams), S9 (Prisma/Raw) | `cli-scaffolded` | **2564** | 37344 | 87469 | 127377 | Guided by netscript CLI + netscript agent mcp stdio invocations (NOTES.md). Mode: cli-scaffolded (baseline captured; excluded untouched UI: 168f / 109088 SLOC). |
| `encore` | S4 (PG/Redis), S7 (Streams), S9 (SQLDatabase/mysql2) | `standalone-packages` | **2490** | 0 | 418 | 2908 | Multi-track standalone Encore.ts v1.58.10 apps bundled into one Dockerfile. |
| `nestjs` | S4 (BullMQ), S5 (worker_threads), S7 (SSE), S9 (TypeORM) | `standalone-packages` | **1601** | 0 | 5606 | 7207 | Standalone multi-track NestJS 11 + Express application. |
| `laravel-rust` | S4 (Redis/PG), S5 (tokio), S7 (SSE), S9 (SQLx PG/MySQL) | `standalone-packages` | **2038** | 0 | 0 | 2038 | Single-crate multi-track Laravel for Rust 0.1.4 binary. |
| `go-worker` | S5 (Goroutine pool) | `standalone-packages` | **195** | 0 | 0 | 195 | Focused S5 zero-dep Go worker server. |
| `dotnet-worker` | S5 (.NET 9 Channel<T>) | `standalone-packages` | **204** | 0 | 0 | 204 | Focused S5 zero-NuGet .NET 9 Channel<T> worker server. |
| `java-worker` | S5 (Java 21 Virtual Threads) | `standalone-packages` | **222** | 0 | 0 | 222 | Focused S5 zero-dep Java 21 HttpServer + Virtual Threads worker. |

## 2. Active API Scope 3-Bucket LOC *(Excluding Untouched `apps/*-web/`)*

| Stack | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Excluded Untouched UI (`files / SLOC`) |
|---|---|---:|---:|---:|---:|---:|
| `netscript` | `cli-scaffolded` | **2564** | 10233 | 5492 | 18289 | 168 / 109088 |
| `encore` | `standalone-packages` | **2490** | 0 | 418 | 2908 | 0 / 0 |
| `nestjs` | `standalone-packages` | **1601** | 0 | 5606 | 7207 | 0 / 0 |
| `laravel-rust` | `standalone-packages` | **2038** | 0 | 0 | 2038 | 0 / 0 |
| `go-worker` | `standalone-packages` | **195** | 0 | 0 | 195 | 0 / 0 |
| `dotnet-worker` | `standalone-packages` | **204** | 0 | 0 | 204 | 0 / 0 |
| `java-worker` | `standalone-packages` | **222** | 0 | 0 | 222 | 0 / 0 |

## 3. Per-Directory / Track Breakdown (`activeApiScope`)

| Stack / Sub-Directory | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` |
|---|---|---:|---:|---:|---:|
| `netscript/services` | `cli-scaffolded` | **2236** | 1562 | 0 | 3798 |
| `netscript/services/_shared` | `cli-scaffolded` | **0** | 63 | 0 | 63 |
| `netscript/services/s4-queues` | `cli-scaffolded` | **544** | 376 | 0 | 920 |
| `netscript/services/s5-workers` | `cli-scaffolded` | **275** | 376 | 0 | 651 |
| `netscript/services/s7-streams` | `cli-scaffolded` | **286** | 376 | 0 | 662 |
| `netscript/services/s9-orm` | `cli-scaffolded` | **1131** | 371 | 0 | 1502 |
| `netscript/plugins` | `cli-scaffolded` | **0** | 6 | 0 | 6 |
| `netscript/database` | `cli-scaffolded` | **183** | 1138 | 72 | 1393 |
| `netscript/database/mysql` | `cli-scaffolded` | **158** | 408 | 34 | 600 |
| `netscript/database/postgres` | `cli-scaffolded` | **25** | 728 | 38 | 791 |
| `netscript/streams` | `cli-scaffolded` | **0** | 100 | 0 | 100 |
| `netscript/workers` | `cli-scaffolded` | **0** | 146 | 0 | 146 |
| `netscript/contracts` | `cli-scaffolded` | **0** | 415 | 0 | 415 |
| `netscript/docker` | `cli-scaffolded` | **93** | 0 | 0 | 93 |
| `encore/tracks/s4-postgres` | `standalone-packages` | **437** | 0 | 0 | 437 |
| `encore/tracks/s4-redis` | `standalone-packages` | **423** | 0 | 0 | 423 |
| `encore/tracks/s7-streams` | `standalone-packages` | **374** | 0 | 0 | 374 |
| `encore/tracks/s9-pg` | `standalone-packages` | **416** | 0 | 0 | 416 |
| `encore/tracks/s9-mysql` | `standalone-packages` | **453** | 0 | 0 | 453 |
