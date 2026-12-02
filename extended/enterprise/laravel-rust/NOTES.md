# Enterprise Chirper (`laravel-rust 0.1.4`) — Architecture & Dependency Notes

## Overview

`extended/enterprise/laravel-rust/` implements all 11 Phase E Enterprise Chirper features on **PostgreSQL 18** and **Redis** (`redis:7-alpine`) using authentic **Laravel for Rust (`laravel-rust` `0.1.4`)** with features `database-postgres`, `redis`, and `opentelemetry` (`default-features = false` to omit Inertia/MiniJinja templating).

One multi-stage release binary (`/usr/local/bin/chirper`, Debian `bookworm-slim`) exposes all four CLI entrypoints declared in [`stack-manifest.json`](./stack-manifest.json):

- `migrate`: idempotently creates Laravel workflow tables (`laravel::workflow::tables!()`), enterprise schema (`authors`, `chirps`, `idempotency_keys`, `outbox_events`, `audit_log`, `dead_letter_jobs`, `stream_events`, `revoked_tokens`), seeds `authors` `1..10` and `chirps` `1..200`, and resets PostgreSQL serial sequences (`setval`).
- `migrate-v2`: executes `SET LOCAL lock_timeout = '5s'; ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT` cleanly under live read/write load.
- `serve-chirps`: boots HTTP routes (`chirps-service`), preloads revoked token hashes, and spawns background tasks via `laravel::task::spawn` for the durable outbox worker (`FOR UPDATE SKIP LOCKED` + `1500ms` visibility reclaim), Redis revocation pub/sub listener, and Redis SSE pub/sub listener.
- `serve-bff`: boots `feed-bff` HTTP routes (`/up`, `/api/v1/feed`, `/api/v1/feed/chirps`, `/api/openapi.json`) calling `CHIRPS_SERVICE_URL` over S2S HTTP without querying Postgres or Redis directly.

---

## First-Party `laravel-rust` (`0.1.4`) Modules Used

- **`laravel::Application` & `ApplicationBuilder::with_config`** (`src/app.rs`, `src/config/*.rs`): application configuration, global `TrustHosts(["*"])` middleware (`src/app.rs`), and graceful shutdown (`app.clone().serve(...)` trapping `SIGTERM` and flushing OTel spans on `LogGuard` drop). Custom config initializers adapt:
  - `opentelemetry`: maps container `SERVICE_NAME` (or `serve-bff`/`serve-chirps` CLI arg fallback) to `OpenTelemetry::service_name` (upstream `FromEnv` only inspects `OTEL_SERVICE_NAME`).
  - `cache`: sets default store to `"redis"` when `CACHE_STORE` is unset (upstream defaults to `"memory"`).
  - `database`: sets default `max_connections` to `32` when `DB_MAX_CONNECTIONS` is unset.
  - `server`: binds `0.0.0.0` (`SERVER_HOST`) and honors `PORT` when `SERVER_PORT` is unset.
- **`#[laravel::console::command]` & `laravel::console::Commands`** (`src/console.rs`): defines `migrate`, `migrate-v2`, `serve-chirps`, `serve-bff`, and `openapi-export`.
- **`laravel::routing::Router` & `routing.api` / `routing.health("/up")`** (`src/routes/api.rs`, `src/app.rs`): Axum-backed HTTP router, health probe endpoint (`/up`), and automatic incoming W3C `traceparent` extraction / `http_server` OTel span creation.
- **`laravel::db` (`Connection<Postgres>`, `Transaction<Postgres>`)** (`src/schema.rs`, `src/outbox.rs`, `src/http/handlers/chirps.rs`, `src/workflow_publish.rs`): transactional SQL execution with `db_query` spans, `FOR UPDATE SKIP LOCKED` claims, and explicit `to_jsonb(c)->>'tags'` queries for zero-downtime v1 -> v2 prepared-statement compatibility.
- **`laravel::cache`** (`src/cache_service.rs`): Redis-backed shared read-through cache (`X-Cache: MISS` / `X-Cache: HIT`) for `GET /api/v1/chirps/:id` and `GET /api/v1/chirps?page=N`, invalidated immediately on write via generation increments (`chirps:chirp_gen:{id}` and `chirps:feed_gen`) so stale concurrent `GET`s cannot overwrite newer writes.
- **`laravel::redis`** (`src/auth.rs`, `src/quota.rs`, `src/outbox.rs`, `src/http/handlers/sse.rs`):
  - `Connection::eval`: 1-RTT atomic Redis Lua sliding-window (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` using Redis `TIME`) enforcing distributed 2-replica write quotas (`429 RATE_LIMITED` + `Retry-After`).
  - `redis::sadd` / `redis::sismember` + `Connection::publish` / `Connection::subscribe`: cross-replica token revocation (`chirper:auth:revoked`) and SSE live event fanout (`chirper:stream:events`).
- **`laravel::http::sse::{Event, EventStream}`** (`src/http/handlers/sse.rs`): authorized SSE stream using `.without_end_event()` and `.keep_alive(15.seconds())`, supporting gap-free `xid8`/`pg_snapshot_xmin(pg_current_snapshot())` cursor replay (`Last-Event-ID` / `?after=`) from PG `stream_events` (`100ms` backup drain tick) and `< 2.0s` termination upon token revocation.
- **`laravel::workflow` (`tables!()`, `#[workflow]`, `Run`, `workflow::find`)** (`src/workflow_publish.rs`, `src/schema.rs`): PG-persisted compensating Saga workflow (`chirps.publish`) with steps `reserve_draft -> publish_index -> notify_audit` and compensating `cancel_draft` on `failAtStep = "index" | "notify"`, executed synchronously on `"sync"` connection.
- **`laravel::http::client::Client`** (`src/http/handlers/bff.rs`): pooled `reqwest`-backed S2S HTTP client used by `feed-bff` to call `CHIRPS_SERVICE_URL`, emitting `http_client` OTel spans and automatically propagating W3C `traceparent` / `tracestate`.
- **`laravel::task::spawn`** (`src/console.rs`, `src/outbox.rs`): spawns long-lived worker/subscriber tasks retaining Laravel `Context`.

---

## Non-Native / Additive Crates & Components

All additional crates in `Cargo.toml` align with major versions already used inside `laravel-rust 0.1.4`:

| Crate / Tool | Purpose in Phase E | Why Needed Beyond `laravel-rust` Core |
|---|---|---|
| `sha2` (`0.11`), `hex` (`0.4`), `subtle` (`2`) | Constant-time Bearer token matching, SHA-256 token hashing for `revoked_tokens`, canonical idempotency payload hashing | First-party `laravel::auth` targets session/database user auth rather than stateless multi-token RBAC + global revocation hashes. |
| `opentelemetry` (`0.33`), `opentelemetry_sdk` (`0.33`), `tracing-opentelemetry` (`0.34`), `tracing` (`0.1`) | Direct W3C `traceparent`/`tracestate` capture in `outbox_events` and parent-context rehydration on async `outbox.process` worker spans (`audit_log.trace_id`) | `laravel_core`'s internal `telemetry` module does not expose `continue_from` / `job_trace` publicly at the crate root. |
| `serde` (`1`), `serde_json` (`1`), `bytes` (`1`), `jiff` (`1.0`), `thiserror` (`2`), `tokio` (`1`), `futures-util` (`0.3`), `clap` (`4.5`), `uuid` (`1`) | Typed DTOs, OpenAPI JSON assembly, raw JSON validation envelope (`VALIDATION_ERROR`), async `watch`/`broadcast`/`Notify` coordination | Standard Rust ecosystem crates matched to `laravel-rust` versions (`tokio::sync::watch`/`broadcast` for SSE & worker shutdown). |
| `openapi-typescript` (`7.13.0`, dev/codegen step) | Generates `generated-client/schema.d.ts` directly from exported `generated-client/openapi.json` (`OpenAPI 3.1.0`) | `laravel-rust 0.1.4` does not ship an OpenAPI emitter or TypeScript SDK generator; schema is served from `src/http/handlers/openapi.rs` and checked in `generated-client/`. |

---

## Required Sidecars & Runtime Environment

- **Sidecars (`stack-manifest.json`):** `["redis"]` (`redis:7-alpine` providing `REDIS_URL=redis://redis:6379`). Used for distributed 2-replica sliding-window quota state, shared read-through cache (`CACHE_STORE=redis`), and cross-replica Pub/Sub for SSE fanout and `< 2s` token revocation.
- **Exporter Flush Tuning:** Container defaults `OTEL_BSP_SCHEDULE_DELAY=200` (ms) so `opentelemetry_sdk`'s `BatchSpanProcessor` exports completed HTTP and `outbox.process` spans to `otel-collector:4318` promptly even during short conformance checks.
