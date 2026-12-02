# Encore.ts MySQL 8.4 Parity Implementation Notes

## Why `mysql2/promise` is used instead of Encore's `SQLDatabase`

Encore's built-in `SQLDatabase` primitive (`encore.dev/storage/sqldb`) and its
Rust-managed connection pool only support **PostgreSQL** natively (`node-pg` /
SQLx Postgres driver inside `encore-runtime.node`). It cannot provision,
migrate, or connect to MySQL databases.

For the fair **MySQL 8.4** framework comparison (`k6/benchmark.js` parity), this
service:

1. Uses Encore.ts (`encore.dev/api` and `encore.dev/service`) for routing,
   request/response typing, Rust HTTP ingress (`encore-runtime.node`), and
   production compilation (`encore build docker`).
2. Uses a standard `mysql2/promise` connection pool in `shared/mysql.ts`
   configured with `connectionLimit: Number(process.env.DB_MAX_CONNECTIONS ?? '20')`
   and `waitForConnections: true`, matching the pool ceiling (`20`) used by
   `laravel-rust`.
3. Ships a standalone idempotent `migrate.ts` script (invoked via
   `chirper-encore-ts migrate` in the container entrypoint) that creates the
   exact `authors` (10 rows) and `chirps` (200 rows) tables and seed fixtures.

See `../encore-ts-pg/` for Encore.ts running with its native first-class
`SQLDatabase` Rust-pooled PostgreSQL 18 integration.

## Production Container Build (`encore build docker`)

`encore-ts/Dockerfile` runs `encore build docker --base scratch` inside the
builder stage (`scripts/capture-encore-build.mjs`) and extracts Encore's
compiled Rust N-API runtime (`/encore/runtimes/js/encore-runtime.node`),
runtime metadata (`/encore/meta`, `/encore/infra.config.json`), and bundled
combined entrypoint (`/workspace/.encore/build/combined/combined/main.mjs`) into
a clean `node:22-bookworm-slim` runtime image. This guarantees the benchmarked
container executes Encore's authentic Rust+V8 production runtime without
requiring a Docker socket mount during `docker build` over `framework-bench-dind`.
