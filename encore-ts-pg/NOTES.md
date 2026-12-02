# Encore.ts Native PostgreSQL 18 Implementation Notes

## Native `SQLDatabase` + Rust Connection Pool

Unlike the MySQL 8.4 parity app (`../encore-ts/`), this variant uses Encore's
first-class database primitive:

- `new SQLDatabase("chirper", { migrations: "./migrations" })` in
  `chirps/chirps.ts`
- Embedded SQL migrations in `chirps/migrations/` creating identical `authors`
  (10 rows) and `chirps` (200 rows) tables and seed fixtures
- Encore's Rust-managed connection pool (`encore-runtime.node` / `sqlx` Postgres
  driver) queried via `db.queryRow` and `db.query` tagged template literals

## Runtime Configuration & Migrations

Encore self-hosted Docker containers configure database hosts, credentials, and
pool sizes via `ENCORE_INFRA_CONFIG_PATH` (`infra.config.json`), and do not run
migrations automatically at startup. To remain compatible with the benchmark
harness (`DATABASE_URL` or `DB_*` env vars and `migrate` deploy step):

- `chirper-encore-ts-pg migrate` runs `migrate.ts` (via `pg`), applies
  `chirps/migrations/*.up.sql` inside transactions, and records versions in the
  Encore-compatible `schema_migrations` table.
- `entrypoint.sh` renders `/tmp/infra.config.json` from `DATABASE_URL` / `DB_*`
  / `DB_MAX_CONNECTIONS` (default `20`) when provided at runtime before `exec`ing
  Encore's compiled production entrypoint.
