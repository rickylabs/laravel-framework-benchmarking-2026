use laravel::db::{self, sqlx::{Postgres, Row}};
use laravel::workflow::{self, Run, RunId, workflow};
use serde::{Deserialize, Serialize};

use crate::cache_service;
use crate::errors::ApiError;
use crate::http::handlers::sse;
use crate::models::{AuthorDTO, ChirpDTO, WorkflowRunResponse};
use crate::outbox::capture_current_trace_headers;

#[derive(laravel::queue::Queueable)]
pub struct PublishChirpWorkflow {
    pub text: String,
    pub author_id: i64,
    pub fail_at_step: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishOutcome {
    pub chirp_id: i64,
    pub state: String,
}

#[workflow(name = "chirps.publish")]
impl PublishChirpWorkflow {
    async fn handle(self, run: &Run) -> laravel::Result<PublishOutcome> {
        let chirp_id = run
            .step(
                "reserve_draft",
                step_reserve_draft(self.author_id, self.text.clone()),
            )
            .tries(1)
            .await?;

        let fail_at = self.fail_at_step.clone();
        let publish_res = run
            .step(
                "publish_index",
                step_publish_index(chirp_id, fail_at.as_deref() == Some("index")),
            )
            .tries(1)
            .await;

        if let Err(err) = publish_res {
            run.step("cancel_draft", step_cancel_draft(chirp_id))
                .tries(1)
                .await?;
            run.set_attribute("compensation_reason", err.to_string());
            return Ok(PublishOutcome {
                chirp_id,
                state: "compensated".to_owned(),
            });
        }

        let notify_res = run
            .step(
                "notify_audit",
                step_notify_audit(chirp_id, fail_at.as_deref() == Some("notify")),
            )
            .tries(1)
            .await;

        if let Err(err) = notify_res {
            run.step("cancel_draft", step_cancel_draft(chirp_id))
                .tries(1)
                .await?;
            run.set_attribute("compensation_reason", err.to_string());
            return Ok(PublishOutcome {
                chirp_id,
                state: "compensated".to_owned(),
            });
        }

        Ok(PublishOutcome {
            chirp_id,
            state: "completed".to_owned(),
        })
    }
}

async fn step_reserve_draft(author_id: i64, text: String) -> laravel::Result<i64> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let row = pg
        .query(
            "INSERT INTO chirps (text, author_id, status)
             VALUES ($1, $2, 'draft')
             RETURNING id",
        )
        .bind(text)
        .bind(author_id)
        .insert_returning()
        .await?
        .ok_or_else(|| laravel::Error::msg("reserve_draft did not return id"))?;
    Ok(row.try_get("id")?)
}

async fn step_publish_index(chirp_id: i64, fail: bool) -> laravel::Result<()> {
    if fail {
        return Err(workflow::fatal(std::io::Error::other(
            "deliberate publish_index failure",
        )));
    }
    let pg = db::default_connection()?.typed::<Postgres>()?;
    pg.query(
        "UPDATE chirps
         SET status = 'indexing', updated_at = NOW()
         WHERE id = $1",
    )
    .bind(chirp_id)
    .update()
    .await?;

    Ok(())
}

async fn step_notify_audit(chirp_id: i64, fail: bool) -> laravel::Result<()> {
    if fail {
        return Err(workflow::fatal(std::io::Error::other(
            "deliberate notify_audit failure",
        )));
    }
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let (traceparent, tracestate, trace_id) = capture_current_trace_headers();

    let mut tx = pg.begin().await?;
    let promoted = tx
        .query(
            "UPDATE chirps
             SET status = 'published', updated_at = NOW()
             WHERE id = $1 AND status IN ('draft', 'indexing', 'published')
             RETURNING id",
        )
        .bind(chirp_id)
        .update_returning()
        .await?;
    if promoted.is_none() {
        return Err(laravel::Error::msg("chirp missing in notify_audit"));
    }

    let row = tx
        .query(
            "SELECT c.id, c.text, c.author_id,
                    to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                    to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at,
                    to_jsonb(c)->>'tags' AS tags,
                    a.username
             FROM chirps c
             JOIN authors a ON a.id = c.author_id
             WHERE c.id = $1",
        )
        .bind(chirp_id)
        .select_one()
        .await?
        .ok_or_else(|| laravel::Error::msg("chirp missing in notify_audit"))?;

    let dto = ChirpDTO {
        id: row.try_get("id")?,
        text: row.try_get("text")?,
        author_id: row.try_get("author_id")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        tags: row.try_get("tags")?,
        author: AuthorDTO {
            id: row.try_get("author_id")?,
            username: row.try_get("username")?,
        },
    };
    let payload = serde_json::to_value(&dto)?;

    tx.query(
        "INSERT INTO outbox_events (chirp_id, payload, poison, traceparent, tracestate, status, attempts)
         VALUES ($1, $2, FALSE, $3, $4, 'processed', 1)",
    )
    .bind(chirp_id)
    .bind(payload.clone())
    .bind(traceparent)
    .bind(tracestate)
    .insert()
    .await?;

    let stream_row = tx
        .query(
            "INSERT INTO stream_events (event_type, chirp_id, payload)
             VALUES ('chirp.created', $1, $2)
             RETURNING seq",
        )
        .bind(chirp_id)
        .bind(payload.clone())
        .insert_returning()
        .await?
        .ok_or_else(|| laravel::Error::msg("missing stream seq"))?;
    let seq: i64 = stream_row.try_get("seq")?;

    tx.query(
        "INSERT INTO audit_log (chirp_id, status, trace_id, attempts)
         VALUES ($1, 'processed', $2, 1)
         ON CONFLICT (chirp_id) DO NOTHING",
    )
    .bind(chirp_id)
    .bind(trace_id)
    .insert()
    .await?;

    tx.commit().await?;

    cache_service::invalidate_chirp_and_feed(chirp_id).await;
    sse::publish_chirp_created(seq, &dto).await;
    Ok(())
}

async fn step_cancel_draft(chirp_id: i64) -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    pg.query(
        "DELETE FROM chirps
         WHERE id = $1 AND status IN ('draft', 'indexing')",
    )
    .bind(chirp_id)
    .delete()
    .await?;

    cache_service::invalidate_chirp_and_feed(chirp_id).await;
    Ok(())
}

pub async fn run_publish_workflow(
    text: String,
    author_id: i64,
    fail_at_step: Option<String>,
) -> Result<WorkflowRunResponse, ApiError> {
    let run_id = PublishChirpWorkflow {
        text,
        author_id,
        fail_at_step,
    }
    .start()
    .on_connection("sync")
    .await
    .map_err(ApiError::internal)?;

    get_workflow_status(run_id)
        .await?
        .ok_or_else(|| ApiError::Internal("workflow run missing after execution".to_owned()))
}

pub async fn get_workflow_status(run_id: RunId) -> Result<Option<WorkflowRunResponse>, ApiError> {
    let Some(info) = workflow::find(run_id).await.map_err(ApiError::internal)? else {
        return Ok(None);
    };

    let outcome = info.output::<PublishOutcome>().map_err(ApiError::internal)?;
    let steps: Vec<String> = info.steps().iter().map(|s| s.name().to_owned()).collect();
    let (chirp_id, state) = match outcome {
        Some(o) => (o.chirp_id, o.state),
        None => {
            let state = match info.status() {
                workflow::Status::Completed => "completed".to_owned(),
                workflow::Status::Failed | workflow::Status::Cancelled => "compensated".to_owned(),
                other => other.as_str().to_owned(),
            };
            (0, state)
        }
    };

    Ok(Some(WorkflowRunResponse {
        id: info.id().to_string(),
        chirp_id,
        state,
        steps,
    }))
}
