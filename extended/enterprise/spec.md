# Phase E Frozen Specification: Enterprise Chirper (PostgreSQL 18, 11 Features)

Every Phase E stack MUST expose two services behind the shared Nginx edge proxy
(`http://proxy:8080`, `worker_rlimit_nofile 65536`):

- **`chirps-service`** (run as **2 replicas**: `chirps-1` and `chirps-2`,
  round-robined behind Nginx on `:8000`)
- **`feed-bff`** (service #2: handles `/api/v1/feed*`, communicates with
  `chirps-service` via `CHIRPS_SERVICE_URL` / S2S RPC)

All persistent business state lives in **PostgreSQL 18** (`DATABASE_URL`).
Stack-specific sidecars (e.g. `redis:7-alpine`, `temporalio/temporal`) MUST be
declared in `stack-manifest.json` so the harness measures Whole-Deployment
Footprint cleanly.

---

## Environment Contract (Provided to Containers)

- `PORT` (default `8000`)
- `DATABASE_URL` (PostgreSQL 18 connection URI, e.g.
  `postgres://postgres:postgres@db:5432/chirper`)
- `REDIS_URL` (only populated if stack declares a `redis` sidecar)
- `TEMPORAL_ADDRESS` (only populated if stack declares a `temporal` sidecar)
- `CHIRPS_SERVICE_URL` (passed to `feed-bff`, e.g. `http://chirps-1:8000` or
  upstream/cluster URL)
- `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. `http://otel-collector:4318`)
- `SERVICE_NAME` (`chirps-service` or `feed-bff`)
- `READER_TOKEN` (default `tok-reader`) -> role `reader`, principal `usr-reader`
- `WRITER_TOKEN` (default `tok-writer`) -> role `writer`, principal
  `usr-writer-1`
- `WRITER2_TOKEN` (default `tok-writer-2`) -> role `writer`, principal
  `usr-writer-2`
- `ADMIN_TOKEN` (default `tok-admin`) -> role `admin`, principal `usr-admin`
- `QUOTA_MAX_REQUESTS` (default `10000`, conformance sets e.g. `10`)
- `QUOTA_WINDOW_SECONDS` (default `60`)
- `LOG_LEVEL` (default `warning`)

---

## CLI / Migration Entrypoints

Each stack container image (`chirps-service` + `feed-bff`, either one
multi-entrypoint image with `CMD` override or separate targets) MUST support:

1. **`migrate`**: Idempotently creates v1 database schema AND seeds `authors`
   `1..10` (`author1`..`author10`) and `chirps` `1..200`
   (`"Chirp 1"`..`"Chirp 200"`, `2026-01-01T00:00:00.000Z`,
   `status = "published"`), then exits `0`.
2. **`migrate-v2`**: Idempotent online migration executed **while `50` RPS
   traffic is live**: adds nullable `tags TEXT NULL` column (or equivalent
   nullable string array/text column serialized as `tags: string | null`) to
   `chirps` without locking writes or causing HTTP `5xx`.
3. **`serve-chirps`**: Serves `chirps-service` HTTP API **and** runs the durable
   outbox worker loop cleanly, trapping `SIGTERM` cleanly.
4. **`serve-bff`**: Serves `feed-bff` HTTP API cleanly, trapping `SIGTERM`
   cleanly.

---

## Frozen HTTP & Functional Requirements (11 Features)

### Health & Schema v1/v2 Compatibility

- `GET /up` on both `chirps-service` and `feed-bff` -> HTTP `200`
  (unauthenticated).
- `ChirpDTO` JSON fields:
  `{ id: number, text: string, author_id: number, created_at: string, updated_at: string, tags?: string | null, author: { id: number, username: string } }`.

### 1. Auth + RBAC Across HTTP & Service-to-Service Calls

- Missing or malformed/unknown `Authorization: Bearer <token>` on any protected
  route -> HTTP `401` JSON `{ "code": "UNAUTHORIZED", ... }`.
- Revoked tokens MUST also return HTTP `401`.
- Write endpoints (`POST /api/v1/chirps`, `PATCH /api/v1/chirps/:id`,
  `POST /api/v1/feed/chirps`, `POST /api/v1/workflows/publish`) require role
  **`writer` or `admin`**. Calling them with `READER_TOKEN` MUST return HTTP
  `403` JSON `{ "code": "FORBIDDEN", ... }` — both directly on `chirps-service`
  AND when routed through `feed-bff`.
- Admin endpoints (`GET /api/v1/admin/*`, `POST /api/v1/admin/*`) require role
  **`admin`** (`writer` and `reader` -> HTTP `403`).
- `GET /api/v1/feed`, `GET /api/v1/chirps`, `GET /api/v1/chirps/:id` are
  readable by unauthenticated/reader callers (never leak private secrets).

### 2. Validated Writes, Typed Error Envelope & Idempotency Key

- `POST /api/v1/chirps` and `POST /api/v1/feed/chirps` accept
  `{ "text": string, "authorId"?: number, "poisonJob"?: boolean, "tags"?: string | null }`.
- `text` trimmed length must be `1..280`; `authorId` defaults to `1` and must
  exist (`1..10`). Invalid payload -> HTTP `422` (or `400`) JSON
  `{ "code": "VALIDATION_ERROR", "message": string }`.
- Header **`Idempotency-Key`**:
  - First valid call persists chirp + outbox event + idempotency record scoped
    to `(principal, key)` and returns `201` with `ChirpDTO`.
  - Repeat call with same `(principal, key)` and canonical payload hash returns
    the **exact same `id` and `ChirpDTO`** (`200` or `201`) **without creating a
    second chirp row or outbox job**.
  - Repeat call with same `(principal, key)` and **different payload** returns
    HTTP **`409`** JSON `{ "code": "IDEMPOTENCY_CONFLICT", "message": string }`.

### 3. Distributed 2-Replica Rolling Quota (`429 + Retry-After`)

- Enforced on write endpoints (`POST /api/v1/chirps`,
  `POST /api/v1/feed/chirps`) per authenticated principal (`usr-writer-1` vs
  `usr-writer-2` are independent buckets!).
- Counts across **both `chirps-service` replicas** (`chirps-1` & `chirps-2`)
  over rolling `QUOTA_WINDOW_SECONDS` (`60`s).
- Note: idempotent replays MUST not bypass or distort strict accounting
  adversely; invalid `401`/`403`/`422` rejected calls should NOT exhaust another
  user's quota.
- Exceeding `QUOTA_MAX_REQUESTS` returns HTTP **`429`** JSON
  `{ "code": "RATE_LIMITED", "message": string }` AND header **`Retry-After`**
  (`integer >= 1`).

### 4. Transactional Outbox -> Durable Queue with Retries & Dead-Letter Store

- Every created chirp commits `chirps` row + `outbox_events` row **inside one
  PostgreSQL transaction**.
- Background worker polls/claims pending outbox jobs durably
  (`FOR UPDATE SKIP LOCKED` / queue claim / stream queue) with crash safety
  (`visibility timeout` / heartbeat reclaim so `kill -9` on one replica never
  strands or duplicates work!):
  - Normal jobs write a single idempotent row in `audit_log`
    (`UNIQUE(chirp_id)`, capturing `chirp_id`, `status: "processed"`,
    `trace_id`, `attempts`).
  - If `poisonJob === true`, processing intentionally fails `3` consecutive
    times (`attempts >= 3`) and transitions to `dead_letter_jobs`
    (`status: "dead_letter"`).
- `GET /api/v1/admin/audit/:chirpId` (`admin`) -> HTTP `200`
  `{ chirp_id, status, trace_id, attempts }` (or `404` if not yet/never
  audited).
- `GET /api/v1/admin/dlq` (`admin`) -> HTTP `200`
  `{ items: [{ id, chirp_id, attempts, last_error, payload }] }`.

### 5. Authorized SSE Feed with Resume-from-Offset & Revocation

- `GET /api/v1/stream/chirps` requires valid **non-revoked**
  `Authorization: Bearer <token>` (any role: `reader`, `writer`, `admin`).
  Unauthenticated or revoked -> `401`.
- Emits every newly created chirp (`status = "published"`) with monotonic
  integer `id: <seq>`, `event: chirp.created`, JSON `data: <ChirpDTO>`.
- **Resume:** Supports `Last-Event-ID` header or `?after=<seq>` query param:
  immediately replays persisted missed events with `seq > after` in ascending
  `seq` order, then continues live tailing (backed by PG `stream_events` / Redis
  pubsub across both replicas).
- **Revocation:** `POST /api/v1/admin/tokens/revoke` (`admin`,
  `{ "token": string }`) stores revocation globally across replicas
  (`revoked_tokens` + pubsub notify) -> active SSE connections using that token
  MUST terminate within **`<= 2.0` seconds**, and subsequent requests with that
  token MUST return `401`.

### 6. Multi-Step Compensating Workflow (`Saga` / Temporal)

- `POST /api/v1/workflows/publish` (`writer`/`admin`,
  `{ "text": string, "authorId"?: number, "failAtStep"?: "index" | "notify" }`):
  - **Step 1 (`reserve_draft`):** Inserts chirp row with `status = "draft"` (not
    returned on public feed).
  - **Step 2 (`publish_index`):** Promotes row to `status = "published"` and
    updates search/cache index. Fails deliberately if `failAtStep === "index"`.
  - **Step 3 (`notify_audit`):** Appends workflow audit event / SSE event. Fails
    deliberately if `failAtStep === "notify"`.
  - **Compensation:** If Step 2 or Step 3 fails, runs compensating step
    (`cancel_draft` / delete or mark `"compensated"` so it NEVER appears on
    `/api/v1/chirps`, `/api/v1/feed`, or `/api/v1/chirps/:id` which must return
    `404` for rolled-back drafts!).
- Returns `201`/`200` (or `202` + poll `GET /api/v1/workflows/:runId` ->
  `{ id, state: "completed" | "compensated", steps: string[] }`; waiting
  synchronously or fast-completing within `<= 3s` keeps conformance
  deterministic).

### 7. Two Services with S2S Call (`feed-bff` -> `chirps-service`)

- `GET /api/v1/feed?page=<N>` is served by **`feed-bff`**, which invokes
  **`chirps-service`** over HTTP/RPC (never querying Postgres directly for
  `/api/v1/chirps`!), enriches/projects
  `{ items: ChirpDTO[], count: number, page: number, next: string | null, previous: string | null, source: "bff" }`,
  and sets response header **`X-Served-By: feed-bff`**.
- `POST /api/v1/feed/chirps` is served by **`feed-bff`**, forwarding
  `Authorization`, `Idempotency-Key`, and W3C `traceparent` to `chirps-service`
  (enforcing exact same `401`/`403`/`422`/`409`/`429` semantics) and sets
  `X-Served-By: feed-bff`.

### 8. Read-Through Cache + Write Invalidation

- `GET /api/v1/chirps/:id` and `GET /api/v1/chirps?page=1` use a shared
  read-through cache (across replicas, e.g. Redis) setting response header
  **`X-Cache: MISS`** then **`X-Cache: HIT`** on subsequent reads.
- `PATCH /api/v1/chirps/:id` (`writer`/`admin`, `{ "text": string }`) and
  `POST /api/v1/chirps` **immediately invalidate** matching cached detail & feed
  page keys so reads `> 500 ms` after mutation never return stale data
  (`X-Cache: MISS` -> fresh `text`).

### 9. OpenAPI `3.x` Spec + Generated Typed Client

- `GET /api/openapi.json` returns valid HTTP `200` OpenAPI **`3.0.x` or
  `3.1.x`** JSON documenting paths `/api/v1/chirps`, `/api/v1/chirps/{id}`,
  `/api/v1/feed`, `/api/v1/feed/chirps`, `/api/v1/workflows/publish`,
  `/api/v1/admin/dlq`, and component schemas (`ChirpDTO`, error shapes).
- Each lane checks in `generated-client/` (generated from its OpenAPI/contract
  toolchain, TypeScript/SDK client cleanly runnable/checkable).

### 10. OTLP Tracing Propagated Through Queue

- Both `feed-bff` and `chirps-service` export OpenTelemetry spans over OTLP
  HTTP/gRPC (`OTEL_EXPORTER_OTLP_ENDPOINT`) containing semantic `service.name`
  (`feed-bff` or `chirps-service`).
- Incoming W3C `traceparent: 00-<32hex traceId>-<16hex spanId>-01` on
  `POST /api/v1/feed/chirps` MUST propagate across:
  1. `feed-bff` server span,
  2. `chirps-service` HTTP/RPC span, and
  3. asynchronous **outbox/worker** processing span **sharing the identical
     `traceId`** (and matching `audit_log.trace_id`!).

### 11. Zero-Downtime Schema Migration (`migrate-v2`)

- While sustained `50` RPS mixed reads + writes are active, running `migrate-v2`
  executes `ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT` cleanly:
  - `0` HTTP `5xx` responses during the entire migration window.
  - Subsequent `POST /api/v1/chirps` with
    `{ "text": "tagged", "tags": "v2,release" }` persists and returns
    `tags: "v2,release"` cleanly via `GET /api/v1/chirps/:id`.
