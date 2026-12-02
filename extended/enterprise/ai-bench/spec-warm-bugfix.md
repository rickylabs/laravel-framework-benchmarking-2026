# Phase E H2 Frozen AI Benchmark — Task 3: Warm-Repo Cross-Replica Concurrency Bug-Fix

> **Benchmark Mode:** Warm-Repo Debugging & Root-Cause Repair (executed on seeded Phase E.1b workspaces where 3 realistic multi-replica concurrency regressions are injected via test fixtures prior to agent start).
> **Blindness Rule:** Diagnose from codebase inspection, local unit/integration runs, and reproducible symptoms below — do NOT inspect `grader.ts` or copy fixes from another stack's directory.

---

## Reproducible Failing Symptoms to Fix (3 Real Multi-Replica Regressions)

### Symptom 1: Stale Cross-Replica Cache Refill After `PATCH` & Cold-Redis `POST`
- **Observed failure:**
  1. When Redis starts cold (`FLUSHALL`) and `GET /api/v1/chirps?page=1` warms page 1 (`count: 200`), a subsequent `POST /api/v1/chirps` still leaves `GET /api/v1/chirps?page=1` returning stale `count: 200` on `X-Cache: HIT` instead of `201`.
  2. When concurrent `GET /api/v1/chirps/:id` requests overlap an in-flight `PATCH /api/v1/chirps/:id` across `chirps-1` and `chirps-2`, subsequent `GET` requests intermittently receive the old pre-`PATCH` `text` for the entire cache TTL instead of the committed new `text`.
- **Required fix:** Ensure feed generation keys advance deterministically on cold Redis miss (`0 -> 1` or monotonic version bump) AND detail caching uses pre-read per-chirp generation keys invalidated atomically after `PATCH`/`POST` commits so stale concurrent `GET`s never poison newer cache generations.

### Symptom 2: Idempotency Replay Leaks Quota & Concurrent Races Double-Insert
- **Observed failure:**
  1. Sending 6 parallel requests with identical `(principal, Idempotency-Key, payload)` across `chirps-1` and `chirps-2` occasionally increments `count` by >1, creates duplicate `outbox` rows, or consumes `> 1` quota token.
  2. Sending a conflicting payload with the same `(principal, Idempotency-Key)` concurrently across replicas fails to consistently return exactly one `201` + conflicting `409 IDEMPOTENCY_CONFLICT` responses.
  3. Exhausting a writer's `QUOTA_MAX_REQUESTS` quota causes subsequent **idempotent replays** (`200`/`201`) of an already-committed key to fail with `429 RATE_LIMITED`.
- **Required fix:** Lookup existing idempotency records before charging quota (and refund/skip quota on concurrent conflict/replay losers), serialize `(principal, idempotency_key)` inside PostgreSQL transaction scope using `pg_advisory_xact_lock(hashtextextended(...))` before re-checking/inserting, and ensure strict 1-chirp / 1-outbox atomicity.

### Symptom 3: Cross-Replica SSE Ordering Gaps & Delayed Token Revocation
- **Observed failure:**
  1. Under a 10-way concurrent write burst, SSE consumers on `GET /api/v1/stream/chirps` skip lower `seq` IDs when higher-`seq` transactions commit milliseconds earlier than lower-`seq` transactions.
  2. Calling `POST /api/v1/admin/tokens/revoke` while a client streams SSE from the sibling replica (`chirps-2`) takes `> 2.0s` (or fails to terminate the stream promptly) when only local in-memory state was notified.
- **Required fix:** Filter PostgreSQL `stream_events` reads by commit-visibility snapshot (`txid < pg_snapshot_xmin(pg_current_snapshot())`) with a fast periodic safety drain tick (`~100ms`), and broadcast global token revocation across Redis Pub/Sub + persistent store so all active SSE connections on both replicas close within `<= 2.0s` (measured from request initiation) and subsequent calls immediately return `401`.

---

## Tooling, CLI & MCP Protocol (Mandatory Instrumentation)

- **NetScript:** Agents **MUST** use **`netscript` CLI** (`netscript agent init --with-docs`, `netscript db`, `netscript generate`, `netscript service`) AND **`netscript agent mcp --project-root <dir>`** (runtime/service/DB/telemetry/guidance inspection tools such as `doctor`, `analyze_service_performance`, `analyze_db_bottlenecks`, `find_guidance`, `find_export`, `list_api_services`) during root-cause diagnosis and verification.
- **Encore.ts:** Use **`encore` CLI** (`encore gen client`, `encore db`/`trace`) and **`encore mcp run`** / `encoredev/skills` where applicable.
- **Laravel for Rust:** Use **`cargo` / `laravel` CLI** + `.agents/skills/*/SKILL.md`.
- Record exact `cliInvocations`, `mcpCalls`, `cliCommandsUsed`, `mcpToolsUsed`, `iterationsToGreen`, and bug-fix notes inside **`bench-manifest.json`**.

---

## Acceptance Bar

All 11 checks in the frozen enterprise regression suite (including concurrent race stress probes, cross-replica cache streaks, SSE commit-ordering burst, and `< 2s` global revocation) MUST pass `100%` alongside clean language typecheck/lint/unit suites, and summarize each root cause & fix plus CLI/MCP instrumentation in `bench-manifest.json`.
