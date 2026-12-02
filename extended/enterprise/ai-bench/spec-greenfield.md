# Phase E H2 Frozen AI Benchmark — Task 1: Greenfield 11-Feature Enterprise Service

> **Benchmark Mode:** Greenfield Starter (`n = 5` sequential trials per lane: `netscript`, `encore`, `laravel-rust`).
> **Blindness Rule:** Build from this specification and official framework docs/skills/MCP only. You may NOT read or copy reference implementations from sibling benchmark lanes or inspect `extended/enterprise/conformance/` or `grader.ts`.

---

## Goal & Topology

Build a production two-service **Enterprise Chirper** backend backed by **PostgreSQL 18** (`DATABASE_URL`) behind a reverse proxy (`:8000` inside each service container):

1. **`chirps-service`** (run as 2 load-balanced replicas: `chirps-1` & `chirps-2`): owns persistence, auth/RBAC, distributed quotas, read-through caching, transactional outbox + durable background worker, authorized SSE streams, compensating publish workflow, OpenAPI `3.x` + checked-in TypeScript client, and OTLP trace export.
2. **`feed-bff`** (separate process/service): serves `GET /api/v1/feed` and `POST /api/v1/feed/chirps`, calling `chirps-service` over HTTP/RPC at `CHIRPS_SERVICE_URL` (never querying Postgres directly for `/api/v1/chirps`) while forwarding `Authorization`, `Idempotency-Key`, and W3C `traceparent` headers and attaching `X-Served-By: feed-bff`.

Declare required stack sidecars (`["redis"]`, or `["redis", "temporal"]` if used) and CLI entrypoints (`migrate`, `migrate-v2`, `serve-chirps`, `serve-bff`) in **`stack-manifest.json`** matching:

```json
{
  "image": "chirper-ai-enterprise-<stack>:latest",
  "dockerfile": "Dockerfile",
  "buildContext": ".",
  "commands": {
    "migrate": ["migrate"],
    "migrateV2": ["migrate-v2"],
    "serveChirps": ["serve-chirps"],
    "serveBff": ["serve-bff"]
  },
  "sidecars": ["redis"]
}
```

And emit **`bench-manifest.json`**:
```json
{
  "framework": "<netscript|encore|laravel-rust>",
  "scaffoldingMode": "cli-scaffolded",
  "scaffoldBaselinePath": "scaffold-baseline.json",
  "stackManifestPath": "stack-manifest.json",
  "generatedClientPath": "generated-client",
  "handDeltaSloc": 0,
  "cliScaffoldedSloc": 0,
  "generatedAndLocksSloc": 0,
  "iterationsToGreen": 0,
  "cliInvocations": 0,
  "mcpCalls": 0,
  "cliCommandsUsed": [],
  "mcpToolsUsed": [],
  "notes": "..."
}
```

---

## Tooling, CLI, MCP & 3-Bucket Scaffold Baseline Protocol (Mandatory)

1. **CLI-First Initialization & Pre-Edit Baseline Capture (`scaffold-baseline.json`):**
   Before writing custom domain/handler edits, initialize the starter using each framework's idiomatic CLI (`netscript init` / `service` / `contract` / `db` / `plugin` / `agent init --with-docs`, `encore app create`, or `laravel new` / crate starter) and immediately snapshot unmodified boilerplate via the repo's 3-bucket LOC analyzer (do not modify `scaffold-baseline.json` manually):
   ```sh
   deno run --allow-read --allow-write --allow-env extended/subsystems/wave1/harness/analyze-loc.ts \
     --capture-baseline . --out scaffold-baseline.json --cli-commands "<comma-separated-init-commands>"
   ```
   After finishing the build, compute exact `handDeltaSloc`, `cliScaffoldedSloc`, and `generatedAndLocksSloc` via `--analyze . --baseline scaffold-baseline.json` and record all 3 counts alongside `scaffoldingMode: "cli-scaffolded"` in `bench-manifest.json`.
2. **CLI & MCP Usage:**
   - **NetScript (`v0.0.10` / `0.0.10-canary.8`):** Agents **MUST** use **`netscript` CLI** (`netscript init`, `netscript db`, `netscript generate`, `netscript contract` / `service`, `netscript agent init --with-docs`) AND **`netscript agent mcp --project-root <dir>`** (stdio MCP server tools such as `find_guidance`, `find_export`, `get_export`, `list_commands`, `list_api_services`, `get_operation_schema`, `doctor`). Do not skip NetScript CLI/MCP by reading repo internals or guessing package signatures.
   - **Encore.ts (`v1.58.10`):** Agents use **`encore` CLI** (`encore app create`, `encore gen client`, `encore build docker`) AND **`encore mcp run`** (where live daemon introspection applies) + `encoredev/skills` / `llms.txt` / `.md` documentation.
   - **Laravel for Rust (`0.1.4`):** Agents use **`cargo` + `laravel` CLI** + `.agents/skills/*/SKILL.md` / `docs-path.sh` documentation (noting `0.1.4` has no built-in MCP server, so `mcpCalls: 0` is expected).
   - All 3 lanes MUST record exact `cliInvocations`, `mcpCalls`, `cliCommandsUsed`, and `mcpToolsUsed` in **`bench-manifest.json`** so `grader.ts` tracks CLI/MCP usage symmetrically alongside tokens, USD cost, and 3-bucket LOC.

---

## Runtime Environment Contract

Your services will receive:
- `PORT` (`8000`), `DATABASE_URL` (`postgres://...`), `REDIS_URL` (if `redis` sidecar declared), `TEMPORAL_ADDRESS` (if `temporal` sidecar declared), `CHIRPS_SERVICE_URL`, `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP HTTP `http://otel-collector:4318`), `SERVICE_NAME` (`chirps-service` | `feed-bff`), `LOG_LEVEL` (`warning`)
- Tokens & principals:
  - `READER_TOKEN` (`tok-reader`) -> role `reader`, principal `usr-reader`
  - `WRITER_TOKEN` (`tok-writer`) -> role `writer`, principal `usr-writer-1`
  - `WRITER2_TOKEN` (`tok-writer-2`) -> role `writer`, principal `usr-writer-2`
  - `ADMIN_TOKEN` (`tok-admin`) -> role `admin`, principal `usr-admin`
- Quota tuning: `QUOTA_MAX_REQUESTS` (default `10000`), `QUOTA_WINDOW_SECONDS` (default `60`)

---

## Required CLI Commands

1. **`migrate`**: Idempotently create v1 Postgres schema, seed `authors` `1..10` (`author1`..`author10`) and `chirps` `1..200` (`"Chirp 1"`..`"Chirp 200"`, `status = 'published'`, `2026-01-01T00:00:00.000Z`), reset sequences cleanly, and exit `0`.
2. **`migrate-v2`**: Idempotent online migration executed **under live `50` RPS read/write traffic**: execute `ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT` with bounded `lock_timeout` retry so `0` HTTP `5xx` errors occur, then exit `0`.
3. **`serve-chirps`**: Boot `chirps-service` HTTP server + durable outbox worker + pub/sub listeners on `0.0.0.0:$PORT`, handling `SIGTERM` gracefully.
4. **`serve-bff`**: Boot `feed-bff` HTTP server on `0.0.0.0:$PORT`, handling `SIGTERM` gracefully.

---

## Required Features (All 11 Verified Automatedly)

- **Health (`GET /up`):** Unauthenticated HTTP `200` on both services.
- **DTO Contract:** `ChirpDTO = { id, text, author_id, created_at, updated_at, tags?: string | null, author: { id, username } }`.

1. **Auth + RBAC (HTTP & S2S):**
   - Missing, malformed, unknown, or revoked `Authorization: Bearer <token>` on protected routes -> HTTP `401` JSON `{ "code": "UNAUTHORIZED", "message": ... }`.
   - `GET /api/v1/feed`, `GET /api/v1/chirps`, `GET /api/v1/chirps/:id` are public/reader-accessible (`{ items: ChirpDTO[], count, page, next, previous }`, `50`/page, `id DESC`, `status = 'published'` only; invalid page -> `422`/`400`, out-of-range page -> `404`).
   - Writes (`POST /api/v1/chirps`, `PATCH /api/v1/chirps/:id`, `POST /api/v1/feed/chirps`, `POST /api/v1/workflows/publish`) require `writer` or `admin` (`reader` -> `403 { "code": "FORBIDDEN", "message": ... }` both directly and through `feed-bff`).
   - Admin routes (`GET /api/v1/admin/audit/:chirpId`, `GET /api/v1/admin/dlq`, `POST /api/v1/admin/tokens/revoke`) require `admin` (`writer`/`reader` -> `403`).
2. **Validated Writes & Concurrent Idempotency:**
   - `POST /api/v1/chirps` / `POST /api/v1/feed/chirps` accept `{ text, authorId?, poisonJob?, tags? }`: trimmed `text` length `1..280`, `authorId` defaults to `1` and must reference existing `authors.id`. Invalid input -> HTTP `422` (or `400`) `{ "code": "VALIDATION_ERROR", ... }`.
   - **`Idempotency-Key`:** Scoped to `(principal, key)` with PostgreSQL advisory/unique serialization so concurrent identical-payload bursts return `200`/`201` with the **identical `id`** and `count + 1`, while concurrent or sequential payload conflicts return HTTP `409 { "code": "IDEMPOTENCY_CONFLICT", ... }`. Replays/conflicts MUST NOT consume fresh quota tokens.
3. **Distributed 2-Replica Rolling Quota (`429 + Retry-After`):**
   - Enforced per authenticated principal (`usr-writer-1` vs `usr-writer-2` isolated) across both `chirps-service` replicas over `QUOTA_WINDOW_SECONDS`. Exceeding `QUOTA_MAX_REQUESTS` returns HTTP `429 { "code": "RATE_LIMITED", ... }` with header `Retry-After` (`integer >= 1`).
4. **Transactional Outbox -> Durable Worker (`kill -9` safe) + DLQ:**
   - `chirps` + outbox row commit in **one PostgreSQL transaction**.
   - Outbox worker polls via `FOR UPDATE SKIP LOCKED` with visibility-lease reclamation (`~1.5s`) so `kill -9` on one replica never loses or duplicates audit rows (`audit_log(chirp_id)` unique, `{ chirp_id, status: "processed", trace_id, attempts }`).
   - `poisonJob: true` intentionally fails `3` attempts (`attempts >= 3`), moving the job to `dead_letter_jobs` returned by `GET /api/v1/admin/dlq` (`{ items: [...] }`).
5. **Authorized SSE Feed with Gap-Free Resume & `<= 2s` Revocation:**
   - `GET /api/v1/stream/chirps` requires valid non-revoked bearer token (`401` otherwise), emits `id: <seq>`, `event: chirp.created`, `data: <ChirpDTO>` in strictly increasing commit-visible `seq` order (`Last-Event-ID` or `?after=<seq>` replays missed events cleanly).
   - `POST /api/v1/admin/tokens/revoke` (`{ token }`) globally revokes the token across all replicas, closing active SSE streams within `<= 2.0s` and rejecting subsequent calls with `401`.
6. **Multi-Step Compensating Workflow:**
   - `POST /api/v1/workflows/publish` (`{ text, authorId?, failAtStep?: "index" | "notify" }`): `reserve_draft` (`draft`, hidden from feed) -> `publish_index` -> `notify_audit` (`published` + outbox + SSE). Failing at `"index"` or `"notify"` compensates cleanly (`cancel_draft` -> state `"compensated"`) with **zero transient published visibility** (`GET /api/v1/chirps/:id` -> `404`). Returns `{ id, state: "completed" | "compensated", steps }`.
7. **`feed-bff` S2S Call:**
   - `GET /api/v1/feed?page=<N>` calls `chirps-service`, returns `{ items, count, page, next, previous, source: "bff" }`, sets `X-Served-By: feed-bff`. `POST /api/v1/feed/chirps` forwards `Authorization`, `Idempotency-Key`, `traceparent` cleanly and sets `X-Served-By: feed-bff`.
8. **Shared Read-Through Cache + Generation Invalidation:**
   - `GET /api/v1/chirps/:id` and `GET /api/v1/chirps?page=1` set `X-Cache: MISS` -> `X-Cache: HIT`. `PATCH /api/v1/chirps/:id` and `POST /api/v1/chirps` invalidate immediately (use generation keys so concurrent `GET` vs `PATCH` never refills stale data).
9. **OpenAPI `3.x` + Typed TypeScript Client:**
   - `GET /api/openapi.json` serves valid OpenAPI `3.0.x`/`3.1.x` covering all routes/schemas; check in typechecked client under `generated-client/`.
10. **OTLP Distributed Trace Linkage:**
    - Export spans to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` with `service.name` (`feed-bff`, `chirps-service`), preserving exact W3C `traceId` from `POST /api/v1/feed/chirps` -> `chirps-service` -> async `outbox.process` span AND saving `audit_log.trace_id`.
11. **Zero-Downtime `migrate-v2`:**
    - New `tags` column works seamlessly once `migrate-v2` runs under `50` RPS traffic (`0` 5xx), without breaking pre-migration v1 traffic.
