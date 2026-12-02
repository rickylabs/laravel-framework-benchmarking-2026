# Phase F Wave F3 — Symmetric 3-Bucket LOC Audit

> **Generated:** `2026-12-02T20:27:11.605Z` by `extended/subsystems/wave1/harness/analyze-loc.ts`
> **Methodological Standard:** Separates **`handDeltaSloc`** (human/agent authored code + scripts + config), **`cliScaffoldedSloc`** (unmodified CLI-generated boilerplate vs `scaffold-baseline.json`), and **`generatedAndLocksSloc`** (`.netscript/`, `.generated/`, `generated-client/`, `openapi.json`, `tokens.json`, lockfiles). Reports both **`fullWorkspace`** and **`activeApiScope`** (`include-ui` for `S1` frontend projects, `exclude-untouched-ui` for API-only stacks).

## 1. Full Workspace 3-Bucket LOC

| Stack | Tracks | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Notes |
|---|---|---|---:|---:|---:|---:|---|
| `netscript` | S3 (@netscript/plugin-sagas KV/PG), S6 (Triggers + Watchers + Cron), S10/S11 (Zod/oRPC + @netscript/telemetry) | `cli-scaffolded` | **1841** | 36878 | 86318 | 125037 | API-only CLI-scaffolded NetScript v0.0.10 Wave F3 workspace. Mode: cli-scaffolded (baseline captured; excluded untouched UI: 168f / 109088 SLOC). |
| `encore` | S3 (Temporal Workflows), S6 (Cron + Webhooks + Watchers), S10/S11 (Encore + OTLP) | `standalone-packages` | **1846** | 0 | 2602 | 4448 | API-only Encore.ts v1.58.10 Wave F3 services. |
| `nestjs` | S3 (BullMQ State Machine), S6 (@nestjs/schedule + Webhooks + Watchers), S10/S11 (Validation + OTLP) | `standalone-packages` | **1347** | 0 | 4863 | 6210 | API-only NestJS 11 Wave F3 application. |
| `laravel-rust` | S3 (laravel::workflow Sagas), S6 (Schedule + Webhooks + Watchers), S10/S11 (serde + tracing-opentelemetry) | `standalone-packages` | **1485** | 0 | 0 | 1485 | API-only Laravel for Rust 0.1.4 Wave F3 binary. |

## 2. Active API Scope 3-Bucket LOC *(Excluding Untouched `apps/*-web/`)*

| Stack | Policy | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Excluded Untouched UI (`files / SLOC`) |
|---|---|---|---:|---:|---:|---:|---:|
| `netscript` | `exclude-untouched-ui` | `cli-scaffolded` | **1841** | 9767 | 4341 | 15949 | 168 / 109088 |
| `encore` | `exclude-untouched-ui` | `standalone-packages` | **1846** | 0 | 2602 | 4448 | 0 / 0 |
| `nestjs` | `exclude-untouched-ui` | `standalone-packages` | **1347** | 0 | 4863 | 6210 | 0 / 0 |
| `laravel-rust` | `exclude-untouched-ui` | `standalone-packages` | **1485** | 0 | 0 | 1485 | 0 / 0 |

## 3. Per-Directory / Track Breakdown (`activeApiScope`)

| Stack / Sub-Directory | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` |
|---|---|---:|---:|---:|---:|
| `netscript/services` | `cli-scaffolded` | **1569** | 1207 | 0 | 2776 |
| `netscript/services/_shared` | `cli-scaffolded` | **0** | 63 | 0 | 63 |
| `netscript/services/s10-validation` | `cli-scaffolded` | **234** | 385 | 0 | 619 |
| `netscript/services/s3-sagas` | `cli-scaffolded` | **850** | 379 | 0 | 1229 |
| `netscript/services/s6-triggers` | `cli-scaffolded` | **485** | 380 | 0 | 865 |
| `netscript/plugins` | `cli-scaffolded` | **0** | 6 | 0 | 6 |
| `netscript/database` | `cli-scaffolded` | **0** | 894 | 38 | 932 |
| `netscript/database/postgres` | `cli-scaffolded` | **0** | 892 | 38 | 930 |
| `netscript/workers` | `cli-scaffolded` | **0** | 146 | 0 | 146 |
| `netscript/sagas` | `cli-scaffolded` | **94** | 147 | 0 | 241 |
| `netscript/triggers` | `cli-scaffolded` | **27** | 130 | 0 | 157 |
| `netscript/contracts` | `cli-scaffolded` | **49** | 315 | 0 | 364 |
| `netscript/docker` | `cli-scaffolded` | **67** | 0 | 0 | 67 |
| `encore/tracks/s10-validation` | `standalone-packages` | **405** | 0 | 0 | 405 |
| `encore/tracks/s3-temporal` | `standalone-packages` | **632** | 0 | 0 | 632 |
| `encore/tracks/s6-triggers` | `standalone-packages` | **421** | 0 | 0 | 421 |
