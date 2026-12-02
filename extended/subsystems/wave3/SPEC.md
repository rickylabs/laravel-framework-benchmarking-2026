# Phase F Wave F3 Frozen Subsystem Specification (`S3`, `S6`, `S10/S11`)

This specification defines the frozen HTTP, CLI, environment, and sidecar
contracts for **Phase F Wave F3** (`extended/subsystems/wave3/`), matching
`extended/subsystems/ROADMAP.md`.

All implementations MUST run against
`DOCKER_HOST=tcp://framework-bench-dind:2375` with zero host bind mounts. The
Wave F3 harness (`extended/subsystems/wave3/harness/run-wave3.ts`) pins app
containers to
`--cpus=1.0 --cpuset-cpus=2 --memory=4g --memory-swap=4g --ulimit nofile=65536:65536`
(or `1.0` CPU split/pinned replicas when testing 2-replica singleton cron in
`S6`) and sidecars/DBs/OTel collector to
`--cpus=4.0 --cpuset-cpus=4,5,12,13 --memory=4g --memory-swap=4g`.

---

## Packaging & Manifest Contract

Every Wave F3 app directory MAY provide a `wave3-manifest.json` (aligned with
`extended/subsystems/wave3/harness/stacks.json`) declaring image build paths,
`sidecars`, optional `migrateCmd`, and track overrides:

- Multi-track single-image repositories select the active track via
  `WAVE3_TRACK=s3|s6|s10` (and DB schema setup via `WAVE3_COMMAND=migrate` +
  `migrateCmd`), OR via dedicated `Dockerfile`s per track directory.
- Every HTTP server listens on **`0.0.0.0:${PORT}`** (`PORT=8000` default).
- Every HTTP server exposes unauthenticated **`GET /up` -> HTTP `200` JSON
  `{ "ok": true }`**.

---

## Track `S3`: Durable Workflows & Compensating Sagas

Compares durable 3-step workflows and automatic compensation across `netscript`
(`kv` & `postgres` — zero Temporal sidecar), `encore` (Temporal), `nestjs`
(BullMQ + Postgres/Redis), and `laravel-rust` (Postgres):

- **Env Contract:**
  - `PORT=8000`
  - `SAGA_BACKEND`: `kv` | `postgres` | `temporal` | `bullmq`
  - `DATABASE_URL`: populated when `postgres` sidecar is declared
  - `REDIS_URL`: populated when `redis` sidecar is declared
  - `TEMPORAL_ADDRESS`: populated when `temporal` sidecar is declared
    (`temporal:7233`)
  - `DENO_KV_PATH`: durable local file path inside container (default
    `/var/lib/wave3/s3.sqlite`) when `SAGA_BACKEND=kv` (must survive
    `docker kill -s KILL` + `docker start`)
  - `INITIAL_QUOTA`: starting quota units (default `10000`)
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `POST /sagas/publish`
     - Request JSON:
       `{ "chirpId": string, "failStep3"?: boolean, "delayMs"?: number, "async"?: boolean }`
       (`failStep3` default `false`, `delayMs` default `0`, `async` default
       `false`).
     - Executes a durable 3-step saga:
       1. `reserve_quota`: reserves 1 quota unit (idempotent on `chirpId`).
       2. `persist_chirp`: durably writes `chirpId` record to chirps store.
       3. `notify_audit`: if `failStep3 === true`, intentionally fails -> runs
          compensating steps in reverse order (`release_chirp`, `release_quota`)
          until status reaches `"compensated"` with `0` leaked quota and `0`
          active chirp rows for `chirpId`. Otherwise completes audit entry and
          marks status `"completed"`.
     - If `async === true` or `delayMs > 0`, persists durable workflow state
       before responding and MAY return HTTP **`202`**
       `{ "sagaId": string, "chirpId": string, "status": "running" }` (or
       complete inline returning `200`/`201`). When `async !== true` and
       `delayMs === 0`, MAY complete synchronously and return `200`/`201`
       `{ "sagaId": string, "chirpId": string, "status": "completed" | "compensated" }`.
     - **Mid-flight crash recovery:** When interrupted by `docker kill -s KILL`
       while running (`delayMs >= 400`, `async: true`) and restarted via
       `docker start`, residual workflows MUST resume cleanly from durable state
       to `"completed"` (or `"compensated"` if `failStep3`) with **zero
       duplicate** chirps/audit rows and **zero leaked** quota.
  3. `GET /sagas/:id`
     - Response `200` JSON:
       ```json
       {
         "sagaId": "...",
         "chirpId": "...",
         "status": "completed",
         "stepsCompleted": ["reserve_quota", "persist_chirp", "notify_audit"],
         "compensatedSteps": [],
         "attempts": 1
       }
       ```
       (`404` if missing).
  4. `GET /stats`
     - Response `200` JSON:
       ```json
       {
         "completedSagas": 100,
         "compensatedSagas": 10,
         "runningSagas": 0,
         "reservedQuota": 0,
         "activeChirps": 100,
         "auditRecords": 100,
         "leakedQuota": 0
       }
       ```
       (`reservedQuota === 0` and `leakedQuota === 0` whenever
       `runningSagas === 0`; `activeChirps === completedSagas`;
       `auditRecords === completedSagas`).

---

## Track `S6`: Webhooks, File Watchers & Distributed Cron

Measures inbound HMAC webhook validation + replay/idempotency safety, filesystem
watcher burst coalescing (`1,000` mutations), and 2-replica singleton cron
locking across `netscript`, `encore`, `nestjs`, and `laravel-rust`:

- **Env Contract:**
  - `PORT=8000`
  - `WEBHOOK_SECRET`: shared HMAC-SHA256 signing secret (default
    `wave3-webhook-secret`)
  - `WATCH_DIR`: directory inside container watched from startup (default
    `/tmp/wave3-watch`)
  - `CRON_INTERVAL_MS`: cron tick interval in ms (default `500`)
  - `REPLICA_ID`: instance identifier (`replica-1` / `replica-2`)
  - `REDIS_URL` / `DATABASE_URL`: shared distributed lock store across the 2
    replicas
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `POST /webhooks/ingest`
     - Validates:
       - `X-Signature-256`: `sha256=<lowercase hex HMAC-SHA256 of raw body>`
         using `WEBHOOK_SECRET`
       - `X-Timestamp`: integer UTC epoch seconds; MUST reject requests where
         `|nowSec - ts| > 60`
       - `X-Delivery-Id`: non-empty delivery identifier for idempotent dedupe
     - Bad/missing signature or stale/missing timestamp -> HTTP **`401`**
       `{ "code": "UNAUTHORIZED", "message": string }`.
     - Valid new `X-Delivery-Id` -> HTTP **`202`**
       `{ "accepted": true, "deliveryId": string, "duplicate": false }`.
     - Repeat `X-Delivery-Id` -> HTTP **`200`** (or `202`)
       `{ "accepted": true, "deliveryId": string, "duplicate": true }` without
       re-executing webhook handler side effects.
  3. `POST /watchers/burst`
     - Request JSON: `{ "files"?: number, "mutations"?: number }` (defaults
       `files: 50`, `mutations: 1000`).
     - Rapidly performs `mutations` file write/touch operations distributed
       across `files` files inside `WATCH_DIR`, recording timestamps per
       mutation so the running watcher (`@netscript/watchers` / `notify` /
       `fs.watch`) observes and debounces/coalesces events.
     - Response `200` (or `202`) JSON:
       `{ "started": true, "files": number, "mutations": number }`.
  4. `GET /watchers/stats`
     - Response `200` JSON:
       ```json
       {
         "watchDir": "/tmp/wave3-watch",
         "mutationsIssued": 1000,
         "eventsSeen": 1000,
         "coalescedCount": 52,
         "p50Ms": 4.2,
         "p99Ms": 18.5,
         "settled": true
       }
       ```
       (`settled: true` once watcher quiet period completes after the latest
       burst; `eventsSeen > 0`, `coalescedCount >= 1`,
       `coalescedCount <=
       eventsSeen` when debounced).
  5. `GET /cron/stats`
     - Executed by running **2 container replicas** (`replica-1` and
       `replica-2`) sharing the distributed lock store (`REDIS_URL` or
       `DATABASE_URL`) with tick slot `Math.floor(nowMs / CRON_INTERVAL_MS)`.
     - Response `200` JSON:
       ```json
       {
         "replicaId": "replica-1",
         "localExecutions": 3,
         "totalClusterExecutions": 6,
         "distinctTicks": 6,
         "duplicateTickExecutions": 0,
         "jitterMs": { "p50": 3.1, "p99": 9.4 }
       }
       ```
       (Cluster invariant: `duplicateTickExecutions === 0` and
       `replica1.localExecutions + replica2.localExecutions === distinctTicks`).

---

## Track `S10` / `S11`: Contract Validation, Serialization & OTLP Instrumentation Tax

Benchmarks nested schema validation and JSON round-trip serialization across
`200 B`, `10 KB`, and `100 KB` payloads (`S10`), and measures exact throughput /
`p99` latency / memory delta when toggling OpenTelemetry tracing
`OTEL_ENABLED=0` vs `OTEL_ENABLED=1` (`100%` sampled to
`otel/opentelemetry-collector-contrib`) (`S11`):

- **Env Contract:**
  - `PORT=8000`
  - `OTEL_ENABLED`: `0` | `1`
  - `OTEL_EXPORTER_OTLP_ENDPOINT`: populated when `OTEL_ENABLED=1`
    (`http://otel-collector:4318`)
  - `OTEL_TRACES_SAMPLER`: `always_on` when `OTEL_ENABLED=1`
  - `SERVICE_NAME`: e.g. `wave3-s10-netscript`
- **Payload Schema for `POST /echo/validate`:**
  ```json
  {
    "requestId": "req-1",
    "author": { "id": 1, "username": "author1", "verified": true },
    "items": [
      {
        "id": 1,
        "text": "chirp text",
        "tags": ["bench", "s10"],
        "metrics": { "likes": 10, "reposts": 2 },
        "nested": { "region": "us", "flags": [true, false] }
      }
    ]
  }
  ```
  Validation constraints (checked cleanly at runtime):
  - `requestId`: non-empty string
  - `author`: `{ id: int >= 1, username: non-empty string, verified: boolean }`
  - `items`: non-empty array (`1..5000`), where each item has `id: int >= 1`,
    `text: non-empty string (<= 1000 chars)`, `tags: string[]`,
    `metrics: { likes: int >= 0, reposts: int >= 0 }`,
    `nested: { region: "us" | "eu" | "apac", flags: boolean[] }`
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `POST /echo/validate`
     - Invalid payload -> HTTP **`400` or `422`**
       `{ "code": "VALIDATION_ERROR", "message": string }`.
     - Valid payload -> HTTP **`200`** JSON:
       `{ "ok": true, "count": number, "checksum": number, "data": { "requestId": string, "author": object, "items": array } }`
       where `checksum` is
       `items.reduce((sum, x) => sum + x.id + x.metrics.likes, 0)`.
     - When `OTEL_ENABLED=1`, records and exports server/validation spans to
       `OTEL_EXPORTER_OTLP_ENDPOINT` preserving any incoming W3C `traceparent`
       `traceId` and setting `service.name` = `SERVICE_NAME`. When
       `OTEL_ENABLED=0`, exports `0` OTLP spans.
  3. `GET /stats`
     - Response `200` JSON:
       `{ "validatedCount": number, "rejectedCount": number, "otelEnabled": boolean }`.
