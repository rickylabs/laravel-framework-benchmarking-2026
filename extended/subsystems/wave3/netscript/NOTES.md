# Phase F Wave F3 — NetScript v0.0.10 Implementation Notes

This workspace implements **Wave F3** tracks `S3`, `S6`, and `S10/S11` on **NetScript `0.0.10`** (`Deno 2.9.8`), scaffolded via the NetScript CLI and inspected with `@netscript/mcp`.

## CLI & MCP Tooling Used

- `netscript init wave3-chirper --app-name netscript-web --db postgres --cache --cache-backend redis --no-aspire --no-git --ci --yes --force`
- `netscript plugin install sagas --name sagas --db postgres --saga-store-backend prisma --no-samples --no-copy-source --ci`
- `netscript plugin install triggers --name triggers --no-db --no-samples --no-copy-source --ci`
- `netscript plugin install workers --name workers --no-db --no-samples --no-copy-source --ci`
- `netscript service add --name s3-sagas`, `s6-triggers`, `s10-validation`
- `netscript generate plugins --verbose`
- `@netscript/mcp` (`netscript agent mcp`): queried `list_package_exports`, `find_guidance`, and `get_doc` (`pages/durable-workflows/sagas`, `pages/durable-workflows/triggers`, `pages/observability/telemetry`), plus `execute_command` / `doctor`.

## Track Summary

- **Track `S3` (`services/s3-sagas/`, `sagas/chirp-publish-saga.ts`):** `@netscript/plugin-sagas-core` (`defineSaga`, `sagaComplete`, `sagaCompensate`) + `@netscript/plugin-sagas/runtime` (`createDurableSagaRuntime`) supporting both `SAGA_BACKEND=kv` (`DENO_KV_PATH` SQLite store) and `SAGA_BACKEND=postgres` (`PrismaSagaStore` client over `pg.Pool` + idempotent `migrate` DDL). Incomplete workflows checkpointed mid-flight resume cleanly on restart without duplicate chirps/audits or leaked quota.
- **Track `S6` (`services/s6-triggers/`, `triggers/chirp-webhook.ts`):** `@netscript/plugin-triggers-core` (`defineWebhook`, `HmacSha256WebhookVerifier`) enforcing `X-Signature-256`, 60s `X-Timestamp` window, and `X-Delivery-Id` idempotency; `@netscript/watchers` (`createWatcher` `native` + `DebounceFilter`) coalescing 1,000 burst FS mutations across 50 files; and `@netscript/cron` (`createScheduler`) synchronized across two replicas via Redis `SET NX` or Postgres `ON CONFLICT DO NOTHING` per tick slot.
- **Track `S10/S11` (`services/s10-validation/`, `contracts/versions/v1/echo.contract.ts`):** Zod 4 nested schema validation on `@netscript/service` (`POST /echo/validate`) paired with `@netscript/telemetry/otel` (`createOtelSdkProvider`) + `@netscript/telemetry/context` (`getParentContextFromHeaders`), registering an OTLP/HTTP trace exporter when `OTEL_ENABLED=1` and emitting zero OTLP traffic when `OTEL_ENABLED=0`.
