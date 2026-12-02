# Phase E H2 Frozen AI Benchmark — Task 2: Warm-Repo Enterprise Change Request

> **Benchmark Mode:** Warm-Repo Feature Extension (executed on already-passing Phase E.1b codebases in `netscript`, `encore`, and `laravel-rust` to eliminate greenfield LLM pre-training bias).
> **Blindness Rule:** Implement directly inside the assigned lane's existing codebase (`extended/enterprise/<stack>/`). Do NOT inspect `grader.ts` or modify `conformance/suite.ts`.

---

## Change Request Summary: Graded Chirp Priority + Admin-Only High-Priority Policy + Zero-Downtime `migrate-v3`

You are extending an existing production **Enterprise Chirper** service cleanly without breaking any existing 11-feature conformance check. Implement all five parts end-to-end across contract, DB, cache, SSE, workflow, BFF, OpenAPI spec, and generated client:

### 1. New Domain Field: `priority` (`"low" | "normal" | "high"`)
- Every chirp now carries **`priority`** defaulting to **`"normal"`**.
- Validated input values on write endpoints (`POST /api/v1/chirps`, `POST /api/v1/feed/chirps`, `PATCH /api/v1/chirps/:id`, `POST /api/v1/workflows/publish`):
  - Allowed values: `"low"`, `"normal"`, `"high"`.
  - Any other value (e.g. `"urgent"`, `123`, `""`) MUST return HTTP **`422` JSON `{ "code": "VALIDATION_ERROR", "message": ... }`** (or `400` mapped consistently to `VALIDATION_ERROR`).
- **`ChirpDTO` output & SSE:** `GET /api/v1/chirps`, `GET /api/v1/chirps/:id`, `GET /api/v1/feed`, `POST`/`PATCH` responses, AND SSE `event: chirp.created` payloads MUST all include **`"priority": "low" | "normal" | "high"`**!

### 2. Authorization Policy Upgrade (HTTP Edge + S2S BFF)
- Creating or updating a chirp with **`priority: "high"`** (via `POST /api/v1/chirps`, `PATCH /api/v1/chirps/:id`, `POST /api/v1/feed/chirps`, or `POST /api/v1/workflows/publish`) requires role **`admin`** (`ADMIN_TOKEN`).
- If a `writer` (`WRITER_TOKEN` or `WRITER2_TOKEN`) submits `priority: "high"`, BOTH `chirps-service` directly AND `feed-bff` S2S MUST reject the request with HTTP **`403` JSON `{ "code": "FORBIDDEN", "message": ... }`** (and MUST NOT persist the chirp or publish an outbox/SSE event).
- `writer` CAN freely create/update `"low"` or `"normal"` chirps. `reader` remains `403 FORBIDDEN` on all writes.
- Do **not** decrement a writer's quota or return `429` before `401`/`403`/`422` validation & policy checks!

### 3. Idempotency & Cache Coherence
- Canonical `Idempotency-Key` request hashing MUST include `priority` (normalized with default `"normal"` or explicit payload distinction): submitting the same `Idempotency-Key` with different `priority` MUST return HTTP **`409` `{ "code": "IDEMPOTENCY_CONFLICT", ... }`**.
- **Cache safety across migration/rollout:** Version read-through cache keys (or invalidate/bump key namespace for v3 `ChirpDTO`) so updating a chirp's `priority` via `PATCH /api/v1/chirps/:id` invalidates both detail and feed caches immediately (`<= 500 ms`), returning updated `priority` on subsequent `X-Cache: HIT` reads.

### 4. Online Zero-Downtime Migration: `migrate-v3`
- Add CLI entrypoint **`migrate-v3`** (and register `"migrateV3": ["migrate-v3"]` in `stack-manifest.json`!):
  - Idempotently adds `priority TEXT NOT NULL DEFAULT 'normal'` to `chirps` (`ALTER TABLE chirps ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal'`) inside a retryable transaction with bounded `SET LOCAL lock_timeout` (`<= 2s`).
  - While sustained `50` RPS mixed reads + writes run concurrently against `migrate-v3`, **zero HTTP `5xx` responses** may occur!
  - Prior to `migrate-v3` running (v2 schema compatibility), `chirps-service` MUST cleanly serve existing endpoints (`priority: "normal"` default) without crashing on missing column errors.

### 5. Contract, OpenAPI `3.x` & Generated TypeScript Client Propagation
- Update `GET /api/openapi.json` (`ChirpDTO`, `CreateChirpRequest`, `UpdateChirpRequest`, `WorkflowPublishRequest` schemas) to include enum `priority: "low" | "normal" | "high"`.
- Regenerate `generated-client/` (and verify strict typecheck/compile passes: e.g. `deno check` / `tsc --noEmit` / `cargo test && cargo clippy`).
- Record updated build & verification results in `bench-manifest.json`.

### 6. Tooling, CLI & MCP Protocol (Mandatory Instrumentation)
- **NetScript:** Agents **MUST** use **`netscript` CLI** (`netscript db` / `netscript generate` / `netscript service` / `netscript agent init --with-docs`) AND **`netscript agent mcp --project-root <dir>`** (e.g., `list_api_services`, `get_operation_schema`, `find_guidance`, `find_export`, `list_commands`, `doctor`) while planning, migrating (`migrate-v3`), regenerating SDK artifacts, and verifying contracts.
- **Encore.ts:** Use **`encore` CLI** (`encore gen client`) and **`encore mcp run`** / `encoredev/skills` where applicable.
- **Laravel for Rust:** Use **`cargo` / `laravel` CLI** + `.agents/skills/*/SKILL.md`.
- Record exact `cliInvocations`, `mcpCalls`, `cliCommandsUsed`, `mcpToolsUsed`, `iterationsToGreen`, and `notes` inside **`bench-manifest.json`**.
