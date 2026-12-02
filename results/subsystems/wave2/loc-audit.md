# Phase F Wave F2 — Symmetric 3-Bucket LOC Audit

> **Generated:** `2026-12-02T20:44:53.159Z` by `extended/subsystems/wave1/harness/analyze-loc.ts`
> **Methodological Standard:** Separates **`handDeltaSloc`** (human/agent authored code + scripts + config), **`cliScaffoldedSloc`** (unmodified CLI-generated boilerplate vs `scaffold-baseline.json`), and **`generatedAndLocksSloc`** (`.netscript/`, `.generated/`, `generated-client/`, `openapi.json`, `tokens.json`, lockfiles). Reports both **`fullWorkspace`** and **`activeApiScope`** (`include-ui` for `S1` frontend projects, `exclude-untouched-ui` for API-only stacks).

## 1. Full Workspace 3-Bucket LOC

| Stack | Tracks | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Notes |
|---|---|---|---:|---:|---:|---:|---|
| `netscript` | S1 (Fresh 2 + Fresh UI SSR/Islands/Stream), S2 (@netscript/sdk BFF), S8 (@netscript/service/auth + RBAC) | `cli-scaffolded` | **1355** | 38370 | 85800 | 125525 | CLI-scaffolded NetScript v0.0.10 workspace with S1 UI included in active scope. Mode: cli-scaffolded (baseline captured; UI apps/*-web/ included in active scope). |
| `nextjs` | S1 (Next.js App Router + RSC/Suspense) | `standalone-packages` | **573** | 0 | 1259 | 1832 | Next.js App Router S1 frontend application. |
| `rails` | S1 (Rails 8 ERB + Hotwire Turbo/Stimulus) | `standalone-packages` | **410** | 0 | 0 | 410 | Rails 8 ERB + Hotwire S1 frontend application. |
| `dotnet-blazor` | S1 (.NET 9 Blazor SSR + Interactive Server) | `standalone-packages` | **472** | 0 | 0 | 472 | .NET 9 Blazor S1 frontend application. |
| `laravel-rust` | S1 (Inertia + MiniJinja), S2 (BFF HTTP Client), S8 (Auth Guards + RBAC) | `standalone-packages` | **1609** | 0 | 0 | 1609 | Laravel for Rust 0.1.4 S1 SSR/Inertia + S2 BFF + S8 Auth. |
| `encore` | S2 (Encore Client + BFF), S8 (authHandler + Gateway) | `standalone-packages` | **1139** | 0 | 60 | 1199 | API-only Encore.ts v1.58.10 S2/S8 services. |
| `nestjs` | S2 (NestJS BFF), S8 (Guards + RBAC + SSE Revocation) | `standalone-packages` | **966** | 0 | 4353 | 5319 | API-only NestJS 11 S2/S8 application. |

## 2. Active Scope 3-Bucket LOC *(S1 UI `apps/*-web/` Included; API-Only Lanes Exclude Untouched UI)*

| Stack | Policy | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Excluded Untouched UI (`files / SLOC`) |
|---|---|---|---:|---:|---:|---:|---:|
| `netscript` | `include-ui` | `cli-scaffolded` | **1355** | 38370 | 85800 | 125525 | 0 / 0 |
| `nextjs` | `include-ui` | `standalone-packages` | **573** | 0 | 1259 | 1832 | 0 / 0 |
| `rails` | `include-ui` | `standalone-packages` | **410** | 0 | 0 | 410 | 0 / 0 |
| `dotnet-blazor` | `include-ui` | `standalone-packages` | **472** | 0 | 0 | 472 | 0 / 0 |
| `laravel-rust` | `include-ui` | `standalone-packages` | **1609** | 0 | 0 | 1609 | 0 / 0 |
| `encore` | `exclude-untouched-ui` | `standalone-packages` | **1139** | 0 | 60 | 1199 | 0 / 0 |
| `nestjs` | `exclude-untouched-ui` | `standalone-packages` | **966** | 0 | 4353 | 5319 | 0 / 0 |

## 3. Per-Directory / Track Breakdown (`activeApiScope`)

| Stack / Sub-Directory | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` |
|---|---|---:|---:|---:|---:|
| `netscript/services` | `cli-scaffolded` | **817** | 829 | 0 | 1646 |
| `netscript/services/_shared` | `cli-scaffolded` | **0** | 63 | 0 | 63 |
| `netscript/services/s2-bff` | `cli-scaffolded` | **375** | 383 | 0 | 758 |
| `netscript/services/s8-auth` | `cli-scaffolded` | **442** | 383 | 0 | 825 |
| `netscript/plugins` | `cli-scaffolded` | **0** | 6 | 0 | 6 |
| `netscript/database` | `cli-scaffolded` | **0** | 745 | 38 | 783 |
| `netscript/database/postgres` | `cli-scaffolded` | **0** | 743 | 38 | 781 |
| `netscript/streams` | `cli-scaffolded` | **0** | 100 | 0 | 100 |
| `netscript/auth` | `cli-scaffolded` | **0** | 289 | 0 | 289 |
| `netscript/contracts` | `cli-scaffolded` | **49** | 216 | 0 | 265 |
| `netscript/apps` | `cli-scaffolded` | **404** | 29364 | 81993 | 111761 |
| `netscript/apps/netscript-web` | `cli-scaffolded` | **404** | 29364 | 81993 | 111761 |
| `netscript/docker` | `cli-scaffolded` | **54** | 0 | 0 | 54 |
| `encore/tracks/s2-bff` | `standalone-packages` | **445** | 0 | 0 | 445 |
| `encore/tracks/s8-auth` | `standalone-packages` | **431** | 0 | 0 | 431 |
