# Codex (`gpt-6.2-sol`, `reasoningEffort: high`) Phase E.1b Cross-Family Audit & Remediations

- **Audit Date:** `2026-12-02` (prior to any Phase E SLO runs)
- **Audited Commit / State:** Pre-SLO Phase E.1b Core 3 lanes (`encore`, `laravel-rust`, `netscript`), shared harness/proxy/k6 infrastructure, and initial `11/11` conformance artifacts.
- **Child Thread:** `thread:delegated-task:command%3Amcp%3Afd56339f-c656-43ba-a67f-d8c040a40d54%3Adelegate-task%3Acodex-gpt-6-2-sol-e1b-audit-1`

---

## Summary of Codex Findings

**Hold decision:** Held Phase E SLO sweep until the five `MUST-FIX` issues below are fixed and hardened conformance passes `11/11` across all three stacks.

### MUST-FIX Items & Planned Remediations

1. **Gate on delivered load and settled writes (`run-enterprise.ts`, `k6/slo-mixed.js`, `HYPOTHESES.md`)**
   - *Finding:* `sloPassed` ignored `dropped_iterations` and achieved RPS, lacked generator/proxy saturation detection, did not wait/gate on outbox lag & drain at end of SLO run, and `slo-mixed.js` omits active SSE and Saga traffic.
   - *Fix (`@infra-ops`):* Require `deliveryRatio >= 0.98`, `droppedRatio <= 0.005`, `!generatorSaturated` (`k6PeakCpuPct < 185 && proxyPeakCpuPct < 185`), and post-run outbox drain (`outboxPendingAfterDrain === 0` within 15s, recording `outboxPendingAtEnd`, `outboxDrainMs`, `auditLogCount`); add `cache_hits` / `cache_misses` counters to `k6/slo-mixed.js`; record `gitCommit`, `gitDirty`, and `imageDigests` provenance; qualify `HYPOTHESES.md` `H3` explicitly as the feature-enabled HTTP + outbox + OTLP + Redis cache/quota mixed SLO profile.

2. **Remove Encore's per-write PostgreSQL revocation lookup (`encore/chirps/db.ts`, `encore/shared/redis.ts`)**
   - *Finding:* `isTokenRevokedInRedis` conflated a healthy Redis `null` negative with a Redis connection error (`false`), forcing every authenticated request (`POST` / `DELETE` / `workflow` / `admin`) to hit PostgreSQL `revoked_tokens` on top of Redis.
   - *Fix (`@encore-author`):* Return `"revoked" | "active" | "error"` from `isTokenRevokedInRedis` and query PostgreSQL `revoked_tokens` only when Redis returns `"error"`.

3. **Make NetScript's idempotency claim atomic & replay before quota (`netscript/src/services/chirps-service.ts`)**
   - *Finding:* `SELECT ... FOR UPDATE` on `idempotency_records` locks nothing when the key does not yet exist, allowing concurrent identical-key creates to both insert into `chirps` / `netscript_command_outbox` / `stream_events` and commit with `ON CONFLICT DO NOTHING` on `idempotency_records`; also quota was consumed before idempotency replay lookup.
   - *Fix (`@netscript-author`):* Move `idempotency_records` lookup before `redis.quotaStore.consume`, execute `SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 0))` inside `prisma.$transaction`, and remove `ON CONFLICT DO NOTHING` from `idempotency_records` insert. (`suite.ts` Check 2 also updated to test 6-way concurrent identical replay + 4-way concurrent conflicting payload + replay quota conservation.)

4. **Close commit-order SSE skips, transient Saga visibility, and stale 60s detail cache refills across all 3 lanes**
   - *SSE commit visibility (`encore/chirps/sse.ts`, `laravel-rust/src/http/handlers/sse.rs`, `netscript/src/services/chirps-service.ts`):* Add `txid xid8 NOT NULL DEFAULT pg_current_xact_id()` to `stream_events`, filter reads with `WHERE seq > $1 AND txid < pg_snapshot_xmin(pg_current_snapshot()) ORDER BY seq ASC` plus fast backup drain tick so higher-seq fast commits cannot advance cursor past slower in-flight transactions.
   - *Transient `published` Saga visibility (`encore/chirps/temporal/*`, `laravel-rust/src/workflow_publish.rs`, `netscript/src/services/saga-publish.ts`):* Transition `publish_index` to intermediate `status = 'indexing'`, and promote `status = 'published'` atomically inside `notify_audit` after failure injection checks succeed.
   - *Stale 60s detail cache refill (`encore`, `laravel-rust`, `netscript`):* Use per-chirp generation counter (`chirper:chirp:gen:<id>` / `chirps:chirp_gen:<id>`), read generation *before* querying DB on miss, write to versioned key, and `INCR` generation on mutation.

5. **Strengthen conformance & bind to measured images (`conformance/suite.ts`, `netscript/src/db/migrate.ts`, `encore/migrate.ts`, `run-enterprise.ts`)**
   - *Fixes:* Add concurrent identical/conflicting idempotency burst & replay-quota tests (Check 2), 8-write concurrent chaos burst before `kill -9` (Check 4), pre-revoke `2000ms` timer + 10-way concurrent SSE commit ordering (Check 5), concurrent feed polling during `notify` failure Saga rollback (Check 6), overlapping `GET` + `PATCH` + 5x `GET` detail cache refill check (Check 8), true overlapping write assertions `[migStartMs, migEndMs]` on `adminToken` (Check 11), `SET LOCAL lock_timeout = '2s'` with retry on `migrate-v2`, OTLP dropped-span counter in NetScript `otlp.ts`, and `gitCommit` / `imageDigests` provenance in artifacts.

---

## DISCLOSE / TUNED-VARIANT NOTES (Carried into Phase E.1c Reporting)

- **Default Pool Caps & Single-Worker Encore:** PG pools are Encore `20`, Laravel Rust `32`, NetScript `25`. Encore runs single JS worker by default (`worker_pooling: true` reserved for bounded `2/4`-vCPU tuned pass). All three issue two sequential Redis reads on feed hits; Encore & Laravel Rust issue serial `COUNT(*)` + page join on misses and 1-by-1 outbox updates.
- **Workload & OTLP Instrumentation Notes:** `k6/slo-mixed.js` (`60/15/15/10`) is open-loop, alternates feed pages 1–2 while writes churn feed generation, and reads seed IDs 1..200; NetScript rejects unauthenticated `/api/v1/feed/chirps` probes at `feed-bff` whereas competitors forward to `chirps-service`; Encore uses native JS OTLP SDK, Laravel Rust exports DB/Redis child spans, NetScript uses a bounded OTLP HTTP/JSON batcher (with dropped-span telemetry added). NetScript defines/registers its Saga graph in `@netscript/plugin-sagas-core` while `runPublishWorkflow` drives concrete PostgreSQL step execution and compensation.

---

## FAIRNESS PASSES Verified by Codex

- Symmetric `1/2/4` vCPU isolation, Nginx/k6 separate CPUs, `nofile=65536`, common Nginx proxy (`keepalive 128`, unbuffered SSE), no N+1 DB queries across feed/detail endpoints, real HTTP S2S `feed-bff -> chirps-service`, true OTLP `feed-bff -> chirps-service -> outbox.process` span chains matching `audit_log.trace_id`, real atomic Redis quotas/invalidations/revocations, and all 3 generated TypeScript clients typechecking cleanly.
