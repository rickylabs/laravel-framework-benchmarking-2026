# NetScript Enterprise Chirper (`extended/enterprise/netscript/`)

NetScript `v0.0.10` + PostgreSQL 18 + Redis implementation of the frozen 11-feature
Enterprise Chirper contract (`extended/enterprise/spec.md`).

## First-Party NetScript `v0.0.10` Modules Used

- **`@netscript/contracts` (`src/contracts/enterprise.ts`)**: Single Zod 4 + oRPC REST/RPC
  contract source for `ChirpsContract` (`chirps`, `workflows`, `admin`) and `FeedContract`
  (`feed`), paired with `@orpc/openapi` + `ZodToJsonSchemaConverter` for OpenAPI `3.1.1`
  projection (`GET /api/openapi.json` and `generated-client/openapi.json`).
- **`@netscript/service` & `@netscript/service/auth` (`src/services/chirps-service.ts`,
  `src/services/feed-bff.ts`, `src/auth/security.ts`)**:
  `createService()` builder with `.use()`, `.withAuthn()`, `.withAuthz()`, `.withContext()`,
  `.withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc', traceContext: true })`,
  `.withHealth()`, `/up` route, `.onShutdown()`, and `.serve()`.
- **`@netscript/service/rate-limit` (`src/redis/client.ts`)**: Implements the
  `RateLimitStore` contract (`consume` / `check` / `reset`) over an atomic single-RTT
  Redis Lua sliding-window `ZSET` script so 2-replica concurrent requests enforce strict
  per-principal quotas and accurate `Retry-After`.
- **`@netscript/database/commands/postgres` (`src/worker/outbox-worker.ts`)**:
  `createPostgresCommandOutboxRelayStore` polling `netscript_command_outbox` with
  `FOR UPDATE SKIP LOCKED` and 1500 ms lease reclamation (`claimBatch`, `markPublished`,
  `scheduleRetry`, `markTerminal`) for chaos resilience across `kill -9`, plus atomic
  `dead_letter_jobs` escalation after 3 failed attempts.
- **`@netscript/plugin-sagas-core` (`src/services/saga-publish.ts`)**:
  `defineSaga` + `createSagaRuntime` registers and validates the workflow state/compensation
  graph (`chirps.publish`) while `runPublishWorkflow` executes concrete PostgreSQL steps
  (`reserve_draft` (`draft`) -> `publish_index` (`indexing`) -> `notify_audit` (atomic
  `published` + outbox + SSE), and reverse `cancel_draft` -> `compensated` on failure).
- **`@netscript/kv/redis` (`src/redis/client.ts`)**: Uses `RedisKvAdapter` alongside
  generation-key cache invalidation, `chirper:stream:seq` / `chirper:revoked:tokens` pubsub,
  and Redis `SET` persistence for global token revocation.
- **`@netscript/telemetry/context` (`src/telemetry/otlp.ts`)**: W3C `traceparent` parsing and
  child span construction (`parseTraceparent`, `formatTraceparent`) paired with an OTLP
  HTTP/JSON trace batcher posting to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`.
- **`@netscript/sdk/client` (`generated-client/client.ts`)**: Generated typed SDK exposing
  both `@netscript/sdk/client` `createServiceClient` + `defineSdkClientContribution` RPC
  clients and a typed REST/OpenAPI client (`createEnterpriseClient`).

## Non-Native / Additive Components

- **`sidecars: ["redis"]` (`redis:7-alpine`)**: Required for distributed quota enforcement,
  read-through cache generation invalidation, cross-replica SSE wakeups, and instant global
  token revocation propagation across replicas.
- **`pg` + `@prisma/adapter-pg` + `prisma` 7**: Direct PostgreSQL 18 pooling and Prisma 7
  `relationLoadStrategy: 'join'` query generation (compiled via `prisma/.generated` base64
  WASM inside `deno bundle`).
- **`ioredis`**: Powers pub/sub subscriptions (`SUBSCRIBE`) and atomic Lua quota scripts
  (`EVALSHA`/`EVAL`) alongside `@netscript/kv/redis`.
- **Direct OTLP HTTP/JSON Trace Recorder (`src/telemetry/otlp.ts`)**: Emits standard
  `ExportTraceServiceRequest` JSON spans directly to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`
  instead of relying on `OTEL_DENO=true` inside compiled `denort` binaries, preserving
  identical W3C `traceId` across `feed-bff` -> `chirps-service` -> `outbox.process` and
  `audit_log.trace_id`.

## Framework DX Findings Fixed in Middleware

- **Error Envelope Normalization (`src/auth/security.ts`)**: `@netscript/service`'s
  built-in auth middleware emits `{ error, message }` without `code`, and oRPC maps schema
  failures to `400 BAD_REQUEST`. `createEnterpriseHttpMiddleware` normalizes `401`/`403` to
  include `code` (`UNAUTHORIZED`/`FORBIDDEN`) and maps oRPC Zod `400` validation rejections to
  HTTP `422 VALIDATION_ERROR`.
- **Zero-Downtime `migrate-v2` (`src/db/tags-support.ts`)**: `SchemaTagsDetector` lazily
  probes `information_schema.columns` so v1 instances never issue SQL referencing `tags`
  prior to `ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT` and adopt `tags` on the
  next request once migration completes.
- **Prisma 7 Transaction Proxy Bridge (`src/worker/outbox-worker.ts`)**:
  `createPostgresCommandOutboxRelayStore` explicitly rejects transaction objects exposing
  root client methods (`$transaction`, `$connect`, `$disconnect`, `$on`, `$use`, `$extends`).
  Wrapping `tx` with a Proxy hiding those properties matches `@netscript/database`'s own
  Postgres relay test bridge without violating transaction boundaries.
