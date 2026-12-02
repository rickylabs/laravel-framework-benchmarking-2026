use std::time::{Duration, Instant};

use bytes::Bytes;
use laravel::axum::extract::Path;
use laravel::axum::http::StatusCode;
use laravel::db::{
    self,
    sqlx::{Postgres, Row},
};
use laravel::http::{IntoResponse, Json, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::watch;
use uuid::Uuid;

use crate::errors::ApiError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishSagaRequest {
    chirp_id: String,
    #[serde(default)]
    fail_step3: bool,
    #[serde(default)]
    delay_ms: u64,
    #[serde(rename = "async", default)]
    is_async: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishSagaResponse {
    pub saga_id: String,
    pub chirp_id: String,
    pub status: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SagaStatusResponse {
    pub saga_id: String,
    pub chirp_id: String,
    pub status: String,
    pub steps_completed: Vec<String>,
    pub compensated_steps: Vec<String>,
    pub attempts: i32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3StatsResponse {
    pub completed_sagas: i64,
    pub compensated_sagas: i64,
    pub running_sagas: i64,
    pub reserved_quota: i64,
    pub active_chirps: i64,
    pub audit_records: i64,
    pub leaked_quota: i64,
}

pub async fn migrate() -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let mut tx = pg.begin().await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS s3_sagas (
            saga_id TEXT PRIMARY KEY,
            chirp_id TEXT NOT NULL,
            status TEXT NOT NULL,
            fail_step3 BOOLEAN NOT NULL DEFAULT FALSE,
            locked_until TIMESTAMPTZ,
            steps_completed JSONB NOT NULL DEFAULT '[]'::jsonb,
            compensated_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
            attempts INT NOT NULL DEFAULT 1,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE INDEX IF NOT EXISTS idx_s3_sagas_recovery
            ON s3_sagas (status, locked_until, created_at)
            WHERE status = 'running'",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS s3_quota_reservations (
            saga_id TEXT PRIMARY KEY REFERENCES s3_sagas(saga_id) ON DELETE CASCADE,
            chirp_id TEXT NOT NULL,
            state TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS s3_chirps (
            saga_id TEXT PRIMARY KEY REFERENCES s3_sagas(saga_id) ON DELETE CASCADE,
            chirp_id TEXT NOT NULL,
            state TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS s3_audit_records (
            saga_id TEXT PRIMARY KEY REFERENCES s3_sagas(saga_id) ON DELETE CASCADE,
            chirp_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.commit().await?;
    Ok(())
}

pub async fn publish(body: Bytes) -> Result<Response, ApiError> {
    let req: PublishSagaRequest = serde_json::from_slice(&body)?;
    let chirp_id = req.chirp_id.trim().to_owned();
    if chirp_id.is_empty() {
        return Err(ApiError::Validation("chirpId is required".to_owned()));
    }

    let saga_id = format!("saga-{}", Uuid::new_v4());
    let defer_completion = req.is_async || req.delay_ms > 0;

    {
        let pg = db::default_connection()?.typed::<Postgres>()?;
        let mut tx = pg.begin().await?;

        tx.query(
            "INSERT INTO s3_sagas (
                saga_id, chirp_id, status, fail_step3, locked_until,
                steps_completed, compensated_steps, attempts
             )
             VALUES (
                $1, $2, 'running', $3, NOW() + INTERVAL '500 milliseconds',
                '[\"reserve_quota\", \"persist_chirp\"]'::jsonb, '[]'::jsonb, 1
             )",
        )
        .bind(saga_id.clone())
        .bind(chirp_id.clone())
        .bind(req.fail_step3)
        .insert()
        .await?;

        tx.query(
            "INSERT INTO s3_quota_reservations (saga_id, chirp_id, state)
             VALUES ($1, $2, 'reserved')",
        )
        .bind(saga_id.clone())
        .bind(chirp_id.clone())
        .insert()
        .await?;

        tx.query(
            "INSERT INTO s3_chirps (saga_id, chirp_id, state)
             VALUES ($1, $2, 'active')",
        )
        .bind(saga_id.clone())
        .bind(chirp_id.clone())
        .insert()
        .await?;

        tx.commit().await?;
    }

    if defer_completion {
        let bg_saga_id = saga_id.clone();
        let delay = Duration::from_millis(req.delay_ms);
        laravel::task::spawn(async move {
            let start = Instant::now();
            while start.elapsed() < delay {
                let remaining = delay.saturating_sub(start.elapsed());
                let slice = remaining.min(Duration::from_millis(150));
                if slice.is_zero() {
                    break;
                }
                tokio::time::sleep(slice).await;
                if renew_lease(&bg_saga_id).await.is_err() {
                    return;
                }
            }
            if let Err(err) = finish_step3(&bg_saga_id).await {
                tracing::error!(error = %err, saga_id = %bg_saga_id, "async saga completion failed");
            }
        });

        return Ok((
            StatusCode::ACCEPTED,
            Json(PublishSagaResponse {
                saga_id,
                chirp_id,
                status: "running".to_owned(),
            }),
        )
            .into_response());
    }

    let final_status = finish_step3(&saga_id).await?;
    Ok((
        StatusCode::OK,
        Json(PublishSagaResponse {
            saga_id,
            chirp_id,
            status: final_status,
        }),
    )
        .into_response())
}

async fn renew_lease(saga_id: &str) -> Result<(), ApiError> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    pg.query(
        "UPDATE s3_sagas
         SET locked_until = NOW() + INTERVAL '500 milliseconds',
             updated_at = NOW()
         WHERE saga_id = $1 AND status = 'running'",
    )
    .bind(saga_id.to_owned())
    .update()
    .await?;
    Ok(())
}

async fn finish_step3(saga_id: &str) -> Result<String, ApiError> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let mut tx = pg.begin().await?;

    let rows = tx
        .query(
            "SELECT status, chirp_id, fail_step3
             FROM s3_sagas
             WHERE saga_id = $1
             FOR UPDATE",
        )
        .bind(saga_id.to_owned())
        .select()
        .await?;

    let Some(row) = rows.into_iter().next() else {
        tx.commit().await?;
        return Err(ApiError::NotFound("saga not found".to_owned()));
    };

    let current_status: String = row.try_get("status")?;
    if current_status != "running" {
        tx.commit().await?;
        return Ok(current_status);
    }

    let chirp_id: String = row.try_get("chirp_id")?;
    let fail_step3: bool = row.try_get("fail_step3")?;

    let next_status = if fail_step3 {
        tx.query(
            "UPDATE s3_chirps
             SET state = 'released', updated_at = NOW()
             WHERE saga_id = $1",
        )
        .bind(saga_id.to_owned())
        .update()
        .await?;

        tx.query(
            "UPDATE s3_quota_reservations
             SET state = 'released', updated_at = NOW()
             WHERE saga_id = $1",
        )
        .bind(saga_id.to_owned())
        .update()
        .await?;

        tx.query(
            "UPDATE s3_sagas
             SET status = 'compensated',
                 locked_until = NULL,
                 compensated_steps = '[\"release_chirp\", \"release_quota\"]'::jsonb,
                 updated_at = NOW()
             WHERE saga_id = $1",
        )
        .bind(saga_id.to_owned())
        .update()
        .await?;

        "compensated".to_owned()
    } else {
        tx.query(
            "INSERT INTO s3_audit_records (saga_id, chirp_id)
             VALUES ($1, $2)
             ON CONFLICT (saga_id) DO NOTHING",
        )
        .bind(saga_id.to_owned())
        .bind(chirp_id)
        .insert()
        .await?;

        tx.query(
            "UPDATE s3_quota_reservations
             SET state = 'consumed', updated_at = NOW()
             WHERE saga_id = $1",
        )
        .bind(saga_id.to_owned())
        .update()
        .await?;

        tx.query(
            "UPDATE s3_sagas
             SET status = 'completed',
                 locked_until = NULL,
                 steps_completed = '[\"reserve_quota\", \"persist_chirp\", \"notify_audit\"]'::jsonb,
                 updated_at = NOW()
             WHERE saga_id = $1",
        )
        .bind(saga_id.to_owned())
        .update()
        .await?;

        "completed".to_owned()
    };

    tx.commit().await?;
    Ok(next_status)
}

pub async fn run_recovery_worker(mut shutdown_rx: watch::Receiver<bool>) {
    let mut first_boot = true;
    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        match claim_stale_sagas(first_boot).await {
            Ok(saga_ids) => {
                first_boot = false;
                for saga_id in saga_ids {
                    if let Err(err) = finish_step3(&saga_id).await {
                        tracing::error!(error = %err, saga_id = %saga_id, "saga recovery step failed");
                    }
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "saga recovery poll failed");
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }
}

async fn claim_stale_sagas(reclaim_all_running: bool) -> Result<Vec<String>, ApiError> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let rows = pg
        .query(
            "WITH claimed AS (
                SELECT saga_id
                FROM s3_sagas
                WHERE status = 'running'
                  AND ($1::bool OR locked_until IS NULL OR locked_until <= NOW())
                ORDER BY created_at ASC
                LIMIT 16
                FOR UPDATE SKIP LOCKED
             )
             UPDATE s3_sagas s
             SET attempts = s.attempts + 1,
                 locked_until = NOW() + INTERVAL '5000 milliseconds',
                 updated_at = NOW()
             FROM claimed
             WHERE s.saga_id = claimed.saga_id
             RETURNING s.saga_id",
        )
        .bind(reclaim_all_running)
        .use_write_connection()
        .select()
        .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(row.try_get("saga_id")?);
    }
    Ok(out)
}

pub async fn show(Path(saga_id): Path<String>) -> Result<Json<SagaStatusResponse>, ApiError> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let rows = pg
        .query(
            "SELECT saga_id, chirp_id, status, steps_completed, compensated_steps, attempts
             FROM s3_sagas
             WHERE saga_id = $1",
        )
        .bind(saga_id)
        .use_write_connection()
        .select()
        .await?;

    let Some(row) = rows.into_iter().next() else {
        return Err(ApiError::NotFound("saga not found".to_owned()));
    };

    let steps_val: Value = row.try_get("steps_completed")?;
    let comp_val: Value = row.try_get("compensated_steps")?;
    let steps_completed: Vec<String> = serde_json::from_value(steps_val).unwrap_or_default();
    let compensated_steps: Vec<String> = serde_json::from_value(comp_val).unwrap_or_default();

    Ok(Json(SagaStatusResponse {
        saga_id: row.try_get("saga_id")?,
        chirp_id: row.try_get("chirp_id")?,
        status: row.try_get("status")?,
        steps_completed,
        compensated_steps,
        attempts: row.try_get("attempts")?,
    }))
}

pub async fn stats() -> Result<Json<S3StatsResponse>, ApiError> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let rows = pg
        .query(
            "SELECT
                (SELECT COUNT(*)::bigint FROM s3_sagas WHERE status = 'completed') AS completed_sagas,
                (SELECT COUNT(*)::bigint FROM s3_sagas WHERE status = 'compensated') AS compensated_sagas,
                (SELECT COUNT(*)::bigint FROM s3_sagas WHERE status = 'running') AS running_sagas,
                (SELECT COUNT(*)::bigint FROM s3_quota_reservations WHERE state = 'reserved') AS reserved_quota,
                (SELECT COUNT(*)::bigint FROM s3_chirps WHERE state = 'active') AS active_chirps,
                (SELECT COUNT(*)::bigint FROM s3_audit_records) AS audit_records,
                (SELECT COUNT(*)::bigint
                 FROM s3_quota_reservations r
                 JOIN s3_sagas s ON s.saga_id = r.saga_id
                 WHERE s.status IN ('completed', 'compensated', 'failed')
                   AND r.state = 'reserved') AS leaked_quota",
        )
        .use_write_connection()
        .select()
        .await?;

    let row = rows
        .into_iter()
        .next()
        .ok_or_else(|| ApiError::Internal("missing s3 stats row".to_owned()))?;

    Ok(Json(S3StatsResponse {
        completed_sagas: row.try_get("completed_sagas")?,
        compensated_sagas: row.try_get("compensated_sagas")?,
        running_sagas: row.try_get("running_sagas")?,
        reserved_quota: row.try_get("reserved_quota")?,
        active_chirps: row.try_get("active_chirps")?,
        audit_records: row.try_get("audit_records")?,
        leaked_quota: row.try_get("leaked_quota")?,
    }))
}
