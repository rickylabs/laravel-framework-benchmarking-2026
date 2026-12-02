# Phase F Wave F1 Frozen Subsystem Specification (`S4`, `S5`, `S7`, `S9`)

This specification defines the frozen HTTP, CLI, environment, and sidecar
contracts for **Phase F Wave F1** (`extended/subsystems/wave1/`), matching
`extended/subsystems/ROADMAP.md`.

All implementations MUST run against
`DOCKER_HOST=tcp://framework-bench-dind:2375` with zero host bind mounts. The
Wave F1 harness (`extended/subsystems/wave1/harness/run-wave1.ts`) pins app
containers to
`--cpus=1.0 --cpuset-cpus=2 --memory=4g --memory-swap=4g --ulimit nofile=65536:65536`
and sidecars/DBs to
`--cpus=4.0 --cpuset-cpus=4,5,12,13 --memory=4g --memory-swap=4g`.

---

## Packaging & Manifest Contract

Every Wave F1 app directory MAY provide a `wave1-manifest.json` (or align with
`extended/subsystems/wave1/harness/stacks.json`) declaring image build paths and
track commands:

- Multi-track single-image repositories (e.g., `encore/`, `nestjs/`,
  `laravel-rust/`) select the active track via `WAVE1_TRACK=s4|s5|s7|s9` (and
  `S9` schema setup via `CMD ["migrate"]` or `WAVE1_COMMAND=migrate`), OR via
  dedicated `Dockerfile`s per track directory (e.g.,
  `netscript/s4-queues/Dockerfile`).
- Every HTTP server listens on **`0.0.0.0:${PORT}`** (`PORT=8000` default).
- Every HTTP server exposes unauthenticated **`GET /up` -> HTTP `200` JSON
  `{ "ok": true }`**.

---

## Track `S4`: Event-Driven & Queue Backends

Compares queue backends under uniform HTTP ingress + background worker draining:

- **Env Contract:**
  - `PORT=8000`
  - `QUEUE_BACKEND`: `deno-kv` | `garnet` | `redis` | `postgres`
  - `REDIS_URL`: populated when `QUEUE_BACKEND` is `garnet`
    (`redis://garnet:6379`) or `redis` (`redis://redis:6379`)
  - `DATABASE_URL`: populated when `QUEUE_BACKEND=postgres`
    (`postgres://postgres:postgres@db:5432/chirper`)
  - `DENO_KV_PATH`: durable local file path inside container (default
    `/var/lib/wave1/s4.sqlite`) when `QUEUE_BACKEND=deno-kv` (must survive
    `docker kill -s KILL` + `docker start`)
  - `QUEUE_VISIBILITY_TIMEOUT_MS`: lease visibility timeout in ms (default
    `1500`)
  - `QUEUE_MAX_ATTEMPTS`: max delivery attempts before moving to DLQ (default
    `3`)
  - `QUEUE_CONCURRENCY`: worker concurrency (default `16`)
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `POST /enqueue`
     - Request JSON:
       `{ "payload": unknown, "workMs"?: number, "poison"?: boolean }`
       (`workMs >= 0`, default `0`; `poison`, default `false`).
     - Durably persists the job (recording `enqueuedAtMs`) and returns
       **immediately** without executing `workMs` inline.
     - Response: **`202`** JSON `{ "messageId": string }`
  3. `GET /stats`
     - Response: `200` JSON:
       ```json
       {
         "enqueued": 1000,
         "processed": 1000,
         "deadLettered": 0,
         "inFlight": 0,
         "latencyMs": { "p50": 1.2, "p95": 3.5, "p99": 6.1 }
       }
       ```
       (`latencyMs` reports enqueue-to-complete latency percentiles in
       milliseconds across processed jobs; `0` when empty).
  4. `GET /dlq`
     - Response: `200` JSON:
       ```json
       {
         "items": [
           {
             "messageId": "...",
             "attempts": 3,
             "lastError": "...",
             "payload": {}
           }
         ]
       }
       ```
- **Worker & Resilience Semantics:**
  - Normal jobs wait asynchronously for `workMs` ms (`if workMs > 0`) and
    increment `processed` cleanly once.
  - Poison jobs (`poison: true`) fail `QUEUE_MAX_ATTEMPTS` (`3`) consecutive
    times with short deterministic retry backoff (`~50ms–150ms`) and move
    atomically to the persistent DLQ store (`deadLettered++`).
  - **Mid-flight crash recovery:** A job claimed by a worker whose process
    receives `SIGKILL` (`docker kill -s KILL`) before completion MUST be
    reclaimed once `QUEUE_VISIBILITY_TIMEOUT_MS` expires (either after container
    restart `docker start` for embedded Deno KV / single worker, or by peer
    replica for shared brokers) with **zero lost** and **zero duplicate**
    completions. Cumulative `enqueued`, `processed`, `deadLettered`, and DLQ
    rows must persist across `kill -9` + restart.

---

## Track `S5`: Background & Compute Workers (CPU + I/O + Polyglot)

Quantifies CPU worker blocking vs isolate/thread pool concurrency and I/O
fan-out while continuously probing `GET /up`:

- **Env Contract:**
  - `PORT=8000`
  - `WORKER_MODE`: `in-process` | `worker-pool` | `native-pool` (controls
    single-loop vs isolate/worker-thread execution in JS/TS stacks; compiled
    runtimes use their native thread/goroutine/virtual-thread worker pools)
  - `WORKER_POOL_SIZE`: optional pool worker count (default `4` when pooled)
- **Deterministic CPU Kernel:**
  - All stacks MUST implement the exact same pure 32-bit unsigned wrapping mix
    loop for `iterations` steps (default `2_000_000`) so compiler dead-code
    elimination cannot remove work:
    ```ts
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < iterations; i++) {
      h ^= i >>> 0;
      h = Math.imul(h, 0x01000193) >>> 0;
      h ^= h >>> 13;
    }
    ```
    (Rust: `u32::wrapping_mul`, Go: `uint32`, C#: `unchecked uint`, Java:
    `int`). Return `digest` as unsigned 32-bit integer (`0..4294967295`).
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }` (served directly on the main HTTP event
     loop to measure main-thread blocking jitter under saturation)
  2. `POST /jobs/cpu`
     - Request JSON: `{ "iterations"?: number }` (default `2000000`)
     - Runs the deterministic CPU kernel in the configured mode (`in-process` vs
       `worker-pool` / native pool) and returns:
     - Response: `200` JSON
       `{ "ok": true, "mode": string, "iterations": number, "digest": number, "durationMs": number }`
  3. `POST /jobs/io`
     - Request JSON: `{ "delayMs"?: number }` (default `10`)
     - Performs an asynchronous non-blocking delay of `delayMs` ms via the
       worker abstraction and returns:
     - Response: `200` JSON
       `{ "ok": true, "delayMs": number, "durationMs": number }`
  4. `GET /stats`
     - Response: `200` JSON
       `{ "cpuCompleted": number, "ioCompleted": number, "activeWorkers": number, "workerMode": string }`

---

## Track `S7`: Live Streaming & Revocation

Measures SSE fan-out (`100`, `1,000`, `2,500` concurrent subscribers on 1 vCPU),
delivery latency, memory per 1k sockets, `Last-Event-ID` resume, and per-token
live revocation (`<= 2.0s`):

- **Env Contract:**
  - `PORT=8000`
  - `REDIS_URL`: populated only if the stack declares a Redis sidecar
  - `STREAM_MAX_BUFFER`: retained history size for `Last-Event-ID` / `?after=`
    replay (default `10000`)
- **Token Policy:**
  - Any non-empty `token` string NOT present in the revoked set is accepted
    (`tok-sub-0`, `tok-sub-1`, ..., `tok-target`).
  - Missing/empty token or any revoked token MUST receive HTTP `401`
    `{ "code": "UNAUTHORIZED" }`.
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `GET /stream`
     - Reads token from `?token=<tok>` query param OR
       `Authorization: Bearer <tok>` header.
     - Supports resume via `Last-Event-ID` header or `?after=<seq>` query param
       (immediately replays retained events with `seq > after` in ascending
       order, then streams live events).
     - Flushes response headers (`200 OK`, `Content-Type: text/event-stream`,
       `Cache-Control: no-cache`, `: connected\n\n`) immediately on subscribe so
       drivers verify open connections before publishing.
     - Emits each published message as:
       ```text
       id: <seq>
       data: {"seq":<seq>,"payload":<payload>}
       ```
       (Strict `id: <seq>\ndata: <json>\n\n` framing with `\n\n` terminator).
  3. `POST /publish`
     - Request JSON: `{ "count"?: number, "payload"?: unknown }` (`count >= 1`,
       default `1`).
     - Assigns monotonic increasing `seq` (`1, 2, ...`) per message, stores in
       replay buffer, and fans out to all non-revoked connected `/stream`
       subscribers.
     - Response: `200` JSON
       `{ "published": number, "firstSeq": number, "lastSeq": number }`
  4. `POST /revoke`
     - Request JSON: `{ "token": string }`
     - Marks `token` revoked globally, closes ALL open `/stream` sockets using
       that `token` within **`<= 2.0s`**, and ensures non-revoked tokens
       continue receiving subsequent events uninterrupted.
     - Response: `200` JSON `{ "revoked": true, "token": string }`
  5. `GET /stats`
     - Response: `200` JSON
       `{ "subscribers": number, "published": number, "lastSeq": number, "revokedCount": number }`

---

## Track `S9`: Isolated ORM Hot-Path Matrix (MySQL 8.4 & PG 18)

Isolates ORM vs raw SQL driver hot-path throughput on identical schemas and data
across both **PostgreSQL 18** (`postgres:18`) and **MySQL 8.4** (`mysql:8.4`):

- **Env Contract:**
  - `PORT=8000`
  - `DB_ENGINE`: `postgres` | `mysql`
  - `ORM_MODE`: `prisma` | `raw` | `typeorm` | `sqlx` | `encore-sqldb`
  - `DATABASE_URL`: `postgres://postgres:postgres@db:5432/chirper` (PG 18) or
    `mysql://root:root@db:3306/chirper` (MySQL 8.4)
  - `DB_POOL_SIZE`: optional connection pool cap (default `25`)
- **Startup Schema & Seed Command (`migrate` / `--migrate`):**
  - Idempotently creates `authors` and `chirps` tables on the active
    `DB_ENGINE`:
    - `authors`: `id` PK (`1..10`), `username` (`author1`..`author10`)
    - `chirps`: `id` PK (`1..1000` seeded; auto-increment starts `>= 1001`
      cleanly after PG `setval`!), `text` (`"Chirp 1"`..`"Chirp 1000"`),
      `author_id` FK (`1 + ((i - 1) % 10)`), `attributes` (`JSONB` on Postgres
      with GIN index; `JSON` on MySQL), `counter` (`INT NOT NULL DEFAULT 0`),
      `created_at` (`TIMESTAMPTZ` / `DATETIME(3)`).
  - Deterministically sets `attributes` on seed row `i` (`1..1000`):
    - `category`: `["tech", "news", "ops", "bench"][(i - 1) % 4]`
    - `priority`: `1 + ((i - 1) % 5)`
    - `verified`: `(i % 2) === 0`
    - `region`: `i % 3 === 0 ? "eu" : "us"`
  - Exits `0`.
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `GET /orm/pk/:id`
     - Fetches single chirp by primary key joined with
       `author: { id, username }`.
     - Response: `200` JSON
       `{ "id": number, "text": string, "author_id": number, "attributes": object, "counter": number, "created_at": string, "author": { "id": number, "username": string } }`
       (or `404` if missing).
  3. `GET /orm/page?page=1`
     - Executes `COUNT(*)` plus **`50`-row** paginated query joined with
       `authors` (`ORDER BY id DESC` or `ASC`), `limit = 50`,
       `offset = (page - 1) * 50`.
     - Response: `200` JSON
       `{ "items": [ ...50 rows... ], "count": number, "page": number }`
  4. `POST /orm/bulk`
     - Request JSON: `{ "count"?: number }` (default `100`).
     - Inserts `count` (`100`) chirp rows in **one database transaction** using
       idiomatic multi-row insert / batch / `COPY`.
     - Response: `201` JSON `{ "inserted": number }`
  5. `GET /orm/jsonb?category=tech&minPriority=3`
     - Filters `chirps` on JSONB/JSON `attributes` (`category = ?` and
       `priority >= ?`, `ORDER BY id DESC LIMIT 25`) joined with `authors`.
     - Response: `200` JSON `{ "items": [...], "count": number }`
  6. `POST /orm/lock/:id`
     - Inside one database transaction: executes
       `SELECT id, counter FROM chirps WHERE id = ? FOR UPDATE`, increments
       `counter = counter + 1`, persists update, commits, and returns:
     - Response: `200` JSON `{ "id": number, "counter": number }`
