# Encore.ts v1.58.10 — Phase E Enterprise Implementation Notes

## Architecture Overview

- **Single multi-mode container image (`chirper-enterprise-encore:latest`):** Compiled with Encore CLI `v1.58.10` (`encore build docker` captured via `scripts/capture-encore-build.mjs`) running the authentic Rust + V8 runtime (`encore-runtime.node`) alongside pre-bundled Temporal workflow code (`dist/workflow-bundle.js`) and standalone migration runner (`dist/migrate.mjs`).
- **Service isolation (`serve-chirps` vs. `serve-bff`):**
  - `serve-chirps` (`ENCORE_ROLE=chirps`, `hosted_services: ["chirps", "health"]`): serves `chirps-service` HTTP endpoints, authorized SSE stream, OpenAPI JSON, durable `FOR UPDATE SKIP LOCKED` PostgreSQL outbox worker (`1.5s` crash-recovery visibility lease), and Temporal workflow worker (`@temporalio/worker`).
  - `serve-bff` (`ENCORE_ROLE=bff`, `hosted_services: ["feed-bff", "health"]`): serves `/api/v1/feed` and `/api/v1/feed/chirps` with `X-Served-By: feed-bff`, forwarding `Authorization`, `Idempotency-Key`, and W3C `traceparent` over HTTP (`CHIRPS_SERVICE_URL=http://proxy:8001`) to `chirps-service`. `feed-bff` never accesses PostgreSQL directly for feed data.
- **Direct `api-server` routing (`hosted_gateways: []`, `ENCORE_LISTEN_ADDR=0.0.0.0:8000`):**
  - Empirical testing showed Encore's Pingora `api-gateway` (`hosted_gateways: ["api-gateway"]`) unconditionally overwrites incoming external W3C `traceparent` headers with a newly generated trace ID and adds an extra internal loopback proxy hop.
  - Setting `hosted_gateways: []` with `ENCORE_LISTEN_ADDR=0.0.0.0:8000` and explicit `service_discovery` binds Encore's native Axum `api-server` directly behind the benchmark's Nginx edge proxy, preserving incoming W3C `traceparent` headers untouched.

## First-Party Encore Primitives vs. Non-Native Additives

### Encore First-Party Primitives Used

1. **Services & Middleware (`encore.dev/service`, `encore.dev/api`):**
   - `chirps`, `feed-bff`, and `health` Encore services with typed `api(...)` routes and `middleware(...)`.
   - `HandlerResponse` inside service middlewares returns exact spec-required uppercase error envelopes (`UNAUTHORIZED`, `FORBIDDEN`, `VALIDATION_ERROR`, `IDEMPOTENCY_CONFLICT`, `RATE_LIMITED`) with `401`/`403`/`409`/`422`/`429` status codes and custom headers (`Retry-After`, `X-Cache`, `X-Served-By`), because Encore's built-in `APIError` hardcodes lowercase gRPC-style codes (`unauthenticated`, `invalid_argument`, `resource_exhausted`) and cannot attach custom HTTP headers like `Retry-After`.
   - `api.raw` handles `/api/v1/stream/chirps` (`text/event-stream` SSE with `Last-Event-ID` / `?after=` replay and instant stream termination on token revocation) and `/api/openapi.json`.
2. **Database (`encore.dev/storage/sqldb`):**
   - Native `new SQLDatabase("chirper", { migrations: "./migrations" })` backed by Encore's Rust PostgreSQL connection pool and `db.begin()` transactions for single-transaction `chirps + outbox_events + stream_events + idempotency_keys` writes and durable `FOR UPDATE SKIP LOCKED` worker claims.
3. **Auth Definition (`encore.dev/auth`, `encore.dev/api` `Gateway`):**
   - `chirps/gateway.ts` defines `authHandler` + `Gateway`; runtime RBAC and revocation checks execute in service middleware using the shared bearer authenticator so `401` and `403` return the exact JSON error shapes required by `spec.md`.
4. **OpenAPI & Typed Client Generation (`encore gen client`):**
   - `scripts/gen-client.mjs` runs `encore gen client --lang=openapi` -> `openapi.json` and `encore gen client --lang=typescript` -> `generated-client/client.ts` (typechecked via `generated-client/tsconfig.json`).

### Required Sidecars & Non-Native Additives

| Capability | Sidecar / Package | Why Non-Native |
| --- | --- | --- |
| Distributed quota, shared cache, SSE pubsub | `redis:7-alpine` + `ioredis` | Encore `CacheCluster` does not expose Redis Lua scripting (`TIME` + `ZSET` sliding-window quota across replicas) or Pub/Sub channels for cross-replica `<2s` SSE token revocation. |
| Compensating Saga workflow | `temporalio/temporal:latest` + `@temporalio/{client,worker,workflow,activity,common}@1.27.0` | Encore does not include a built-in durable Saga workflow orchestrator; workflows are pre-bundled at build time via `bundleWorkflowCode` (`dist/workflow-bundle.js`). |
| OTLP distributed trace export | `@opentelemetry/{api,core,resources,sdk-trace,context-async-hooks,exporter-trace-otlp-http,semantic-conventions}` | Encore's self-hosted runtime (`encore-runtime.node` `v1.58.10` and `infra.schema.json`) only logs proprietary Encore trace envelopes (`runtimes/core/src/trace/log.rs`) and has no OTLP HTTP/gRPC exporter for `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| Standalone migration CLI (`migrate`, `migrate-v2`) | `pg` | Runs one-shot schema setup/seeding and online `ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT` outside the Encore runtime server lifecycle. |
