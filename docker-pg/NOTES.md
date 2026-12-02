# Laravel Rust 0.1.0 PostgreSQL 18 Compatibility Notes

`laravel-rust` `0.1.0` (the pinned version in `laravel-rust/Cargo.lock`) already
ships the `database-postgres` Cargo feature and `sqlx-postgres` support.

## Upstream Findings (without modifying `laravel-rust/` on disk)

1. **Cargo & `sqlx-postgres` build:** Switching `laravel-rust` from
   `features = ["database-mysql"]` to `features = ["database-postgres"]`
   compiles cleanly with `cargo build --release --locked` because `Cargo.lock`
   already locks `sqlx-postgres v0.9.1`.
2. **Schema migration parity:** `2026_11_17_000000_create_chirper_tables.rs`
   (`tx.schema().create("authors", ...)` and `tx.schema().create("chirps", ...)`)
   executes cleanly on PostgreSQL 18 without changes.
3. **Seed migration MySQL-ism:** `2026_11_17_000001_seed_chirper_data.rs`
   passes `let timestamp = "2026-01-01 00:00:00";` as `&str`. MySQL coerces
   this text parameter to `TIMESTAMP`, whereas PostgreSQL rejects it:
   `column "created_at" is of type timestamp without time zone but expression is of type text`.
   Inside `Dockerfile.laravel-rust-pg`'s container build copy (without editing
   upstream `laravel-rust/`), parsing `timestamp` into `laravel::time::Timestamp`
   (`"2026-01-01T00:00:00Z".parse::<laravel::time::Timestamp>()`) resolves the
   seed migration cleanly and runs `2 migrations ran` -> `10` authors, `200`
   chirps on PostgreSQL 18.
4. **Runtime queries:** With `DB_CONNECTION=pgsql`, `GET /up`,
   `GET /api/v1/chirps`, `GET /api/v1/chirps?page=2`, and
   `GET /api/v1/chirps/200` return HTTP 200 with exact schema parity.

## Build Command

```sh
DOCKER_HOST=tcp://framework-bench-dind:2375 \
  docker build -t chirper-laravel-rust-pg:latest -f docker-pg/Dockerfile.laravel-rust-pg laravel-rust
```
