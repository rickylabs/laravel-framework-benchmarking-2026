use std::time::Duration;

use laravel::db::{self, sqlx::Postgres};

mod workflow_tables {
    laravel::workflow::tables!();
}

pub async fn migrate_v1() -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;

    // Check whether workflow tables already exist so repeated `migrate` runs stay idempotent.
    let existing: i64 = pg
        .query(
            "SELECT COUNT(*)::bigint
             FROM pg_tables
             WHERE schemaname = current_schema() AND tablename = 'workflow_runs'",
        )
        .scalar()
        .await?
        .unwrap_or(0);
    if existing == 0 {
        db::transaction(async |tx| workflow_tables::migrate(tx).await).await?;
    }

    let mut tx = pg.begin().await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS authors (
            id BIGINT PRIMARY KEY,
            username TEXT NOT NULL UNIQUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS chirps (
            id BIGSERIAL PRIMARY KEY,
            text TEXT NOT NULL,
            author_id BIGINT NOT NULL REFERENCES authors(id),
            status TEXT NOT NULL DEFAULT 'published',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE INDEX IF NOT EXISTS idx_chirps_status_id
            ON chirps (status, id DESC)",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE INDEX IF NOT EXISTS idx_chirps_author
            ON chirps (author_id)",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS idempotency_keys (
            principal TEXT NOT NULL,
            idem_key TEXT NOT NULL,
            request_hash TEXT NOT NULL,
            status_code INT NOT NULL,
            response_json JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (principal, idem_key)
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS outbox_events (
            id BIGSERIAL PRIMARY KEY,
            chirp_id BIGINT NOT NULL,
            payload JSONB NOT NULL,
            poison BOOLEAN NOT NULL DEFAULT FALSE,
            traceparent TEXT,
            tracestate TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            attempts INT NOT NULL DEFAULT 0,
            locked_until TIMESTAMPTZ,
            next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            last_error TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE INDEX IF NOT EXISTS idx_outbox_pending
            ON outbox_events (next_run_at, id)
            WHERE status IN ('pending', 'processing')",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS audit_log (
            id BIGSERIAL PRIMARY KEY,
            chirp_id BIGINT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            trace_id TEXT NOT NULL,
            attempts INT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS dead_letter_jobs (
            id BIGSERIAL PRIMARY KEY,
            outbox_id BIGINT UNIQUE,
            chirp_id BIGINT NOT NULL,
            attempts INT NOT NULL,
            last_error TEXT NOT NULL,
            payload JSONB NOT NULL,
            status TEXT NOT NULL DEFAULT 'dead_letter',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS stream_events (
            seq BIGSERIAL PRIMARY KEY,
            event_type TEXT NOT NULL,
            chirp_id BIGINT NOT NULL,
            payload JSONB NOT NULL,
            txid xid8 NOT NULL DEFAULT pg_current_xact_id(),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "ALTER TABLE stream_events
         ADD COLUMN IF NOT EXISTS txid xid8 NOT NULL DEFAULT pg_current_xact_id()",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS revoked_tokens (
            token_hash TEXT PRIMARY KEY,
            revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    // Seed authors 1..10 idempotently
    for id in 1_i64..=10 {
        tx.query("INSERT INTO authors (id, username) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING")
            .bind(id)
            .bind(format!("author{id}"))
            .insert()
            .await?;
    }

    // Seed chirps 1..200 idempotently with deterministic timestamps (batch INSERT via generate_series)
    tx.query(
        "INSERT INTO chirps (id, text, author_id, status, created_at, updated_at)
         SELECT
             g AS id,
             'Chirp ' || g::text AS text,
             ((g - 1) % 10) + 1 AS author_id,
             'published' AS status,
             '2026-01-01T00:00:00Z'::timestamptz AS created_at,
             '2026-01-01T00:00:00Z'::timestamptz AS updated_at
         FROM generate_series(1, 200) AS g
         ON CONFLICT (id) DO NOTHING",
    )
    .insert()
    .await?;

    // Advance serial sequence past seeded IDs so first API insert does not collide on id=1
    tx.query(
        "SELECT setval(
            pg_get_serial_sequence('chirps', 'id'),
            GREATEST(COALESCE((SELECT MAX(id) FROM chirps), 200), 200),
            true
        )",
    )
    .scalar::<i64>()
    .await?;

    tx.commit().await?;
    Ok(())
}

pub async fn migrate_v2() -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let mut last_err = None;
    for attempt in 0..10 {
        let mut tx = pg.begin().await?;
        tx.query("SET LOCAL lock_timeout = '5s'").statement().await?;
        match tx
            .query("ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT")
            .statement()
            .await
        {
            Ok(_) => {
                tx.commit().await?;
                return Ok(());
            }
            Err(err) => {
                drop(tx);
                last_err = Some(err);
                if attempt < 9 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }
    Err(last_err.expect("at least one attempt ran"))
}
