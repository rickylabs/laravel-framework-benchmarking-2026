# Phase E Pre-Registered Hypotheses & Fairness Contract

**Registered:** `2026-12-02` (committed to `origin/main` BEFORE any Phase E lane
code is authored) **Scope (Phase E.1 Core 3):** `NetScript v0.0.10`
(`netscript`) vs. `Encore.ts v1.58.10` (`encore`) vs. `Laravel for Rust`
(`laravel-rust`), all backed by **PostgreSQL 18** (`postgres:18`). **Triggered
by:** Claude Fable 5.2 (`xhigh`) independent audit verdict — _"This benchmark
supports choosing NetScript for integrated enterprise surface area. It does not
support choosing it for throughput, footprint or agent economy over Encore."_ —
and the owner's hypothesis that at real enterprise scope where batteries are
mandatory rather than optional, SLOC, footprint, throughput gap, and agent
economy shift toward NetScript.

---

## Pre-Registered Hypotheses (Published Whichever Way They Fall)

- **H1 (Code Volume & Integration Ceremony):** NetScript's **hand-authored
  SLOC** (excluding generated migrations/clients/specs and lockfiles) is **at or
  below** Encore.ts's and Laravel Rust's across the frozen 11-feature PostgreSQL
  18 enterprise specification, and requires fewer third-party additive
  subsystems.
- **H2 (Warm & Cold Agent Economy):** Across `n >= 5` sequential AI builds per
  lane costed in USD at list API prices (including cached input reads) **plus**
  a warm-repo change-request phase (new field + RBAC/policy + schema migration,
  end-to-end) and bug-fix phase, NetScript's median agent cost (USD and turns)
  is **at or below** Encore.ts's.
- **H3 (SLO Enterprise Capacity):** The throughput gap to Encore (observed as
  `18%–28%` favoring Encore on raw 1-vCPU MySQL two-GET loops, already reversed
  to `2.06×` NetScript lead on two-GET PG 18 due to Encore's N-API row
  streaming) **narrows or favors NetScript** under full enterprise battery load
  (`p99 < 100 ms`, unexpected error rate `< 0.1%`, 10-minute external `k6` runs
  `× 3` across `1`, `2`, and `4` vCPUs on PostgreSQL 18).
- **H4 (Whole-Deployment Footprint):** Once every stack-specific sidecar
  required to satisfy the 11 features (such as Redis, Temporal server, or extra
  brokers) is summed alongside app/BFF containers, NetScript's
  **whole-deployment image size, idle/peak RSS, and cold start** is **at or
  below** Encore.ts's.

---

## Explicitly Registered Counter-Risks & Confounders

1. **OTLP Tracing Risk (cuts against H3):** Encore.ts generates and exports
   OpenTelemetry spans directly inside its compiled Rust runtime
   (`encore-runtime.node`), whereas JS/TS OTel instrumentation in NetScript
   (`@opentelemetry/*`) incurs V8 allocation/async-context overhead per request
   and span. Enabling full OTLP trace propagation (`Feature #10`) may **widen**
   or erode NetScript's PG 18 throughput lead over Encore.
2. **Hand-Rolling Speed Risk (cuts against H1 & H2):** In Step 1.5, Encore
   hand-rolled `195` lines of raw SQL persistence + throttling and still beat
   NetScript on time, tokens, and hand-authored SLOC. Only genuine
   multi-subsystem enterprise scope (`Items 4–6`: transactional outbox + durable
   DLQ, authorized resumable/revocable SSE, compensating workflows, distributed
   2-replica quotas, plus warm change requests) tests whether Encore's
   hand-rolling or Temporal integration outweighs NetScript's built-in
   primitives.
3. **LLM Pre-Training Familiarity Confounder (addressed by H2 Warm Phases):**
   Encore.ts, Express, TypeORM, Spring, and SQLite/Redis APIs sit deep in LLM
   pre-training corpora, whereas NetScript `v0.0.10` and Laravel for Rust
   `0.1.4` do not. Greenfield n=5 AI builds measure _cold discoverability +
   pre-training priors_, while the **warm-repo change-request and bug-fix
   phases** isolate steady-state single-source contract leverage once framework
   familiarity is in context.

---

## Mandatory Anti-Pessimism & Cross-Family Fairness Rules

1. **Same-Origin Engine Allocation:** PostgreSQL 18 (`postgres:18`), Nginx edge
   (`nginx:1.27-alpine`, `worker_rlimit_nofile 65536`), and the OTLP collector
   (`otel/opentelemetry-collector-contrib`) are **shared harness
   infrastructure** with identical resources and are NOT counted as stack
   sidecars. Every stack-specific sidecar (`redis`, `temporal`, queue workers,
   etc.) **IS** counted inside Whole-Deployment Footprint.
2. **No Toy Bypasses:** Every lane MUST pass `100%` of
   `extended/enterprise/conformance/suite.ts` (including multi-replica quota
   race tests, `kill -9` outbox durability chaos, live SSE revocation `<= 2s`,
   OpenAPI + client schema validation, live OTLP trace linkage across
   `feed-bff -> chirps-service -> worker`, and live `migrate-v2` under `50` RPS
   traffic) BEFORE any SLO measurement counts.
3. **Cross-Family Competitor Audit:** Before running Phase E k6 SLO sweeps,
   every Core 3 lane is audited by an independent cross-family session (`codex`
   / `gpt-6.2-sol`) specifically checking that neither `encore` nor
   `laravel-rust` suffers artificial pessimism (such as N+1 SQL queries,
   crippled pool sizes, or awkward library wiring) and that `netscript` receives
   no spec exemptions.
4. **Transparent Default vs. Bounded Tuning:** Each lane measures both its
   **default** configuration and **one bounded tuning pass** whose exact diff
   and SLOC delta are recorded alongside any SLO gain.

---

## Pre-SLO Audit Refinement (2026-12-02 Post-Codex E.1b Audit)

Following the pre-SLO Codex `gpt-6.2-sol` (`reasoningEffort: high`) audit
(`extended/enterprise/AUDIT_CODEX_E1B.md`), two clarifications are locked before
running any Phase E SLO sweep:

1. **Delivery, Generator Saturation, and Post-Run Outbox Drain Gates:** Every
   SLO pass (`sloPassed`) MUST satisfy all seven conditions simultaneously:
   - `http_req_duration` `p(99) < 100 ms`
   - `unexpected_error_rate < 0.001` (`k6` exit code `0`)
   - `deliveryRatio >= 0.98` (`achievedRps / targetRps`)
   - `droppedRatio <= 0.005`
     (`droppedIterations / (totalReqs + droppedIterations)`)
   - `!generatorSaturated` (`k6PeakCpuPct < 185 && proxyPeakCpuPct < 185` on the
     pinned 2-vCPU proxy `6,14` and 2-vCPU k6 `7,15` containers)
   - `outboxPendingAfterDrain === 0` within `15s` of load completion (querying
     `outbox_events` / `netscript_command_outbox` and recording
     `outboxPendingAtEnd`, `outboxDrainMs`, and `auditLogCount`)
   - Full `run-meta.json` / `slo-result.json` provenance (`gitCommit`,
     `gitDirty`, and container `imageDigests`)
2. **Qualified Scope of H3:** **H3 (SLO Enterprise Capacity)** specifically
   measures the **feature-enabled mixed HTTP + live background outbox + OTLP
   trace export + Redis cache/quota SLO profile**
   (`extended/enterprise/k6/slo-mixed.js`: `60%` `GET /api/v1/feed`, `15%`
   `GET /api/v1/chirps/:id`, `15%` `POST /api/v1/feed/chirps`, `10%`
   `401`/`403`/`422` validation/RBAC probes; plus `cache_hits` / `cache_misses`
   counters) with the durable outbox worker draining every accepted write
   cleanly. Active SSE client fan-out and compensating workflow invocations
   (`Features #5–#6`) are verified under concurrent chaos in
   `extended/enterprise/conformance/suite.ts` rather than inside the open-loop
   `k6` HTTP arrival sweep.
