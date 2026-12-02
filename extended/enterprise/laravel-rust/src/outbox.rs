use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;
use laravel::db::{self, Transaction, sqlx::{Postgres, Row}};
use laravel::redis;
use opentelemetry::propagation::TextMapPropagator as _;
use opentelemetry::trace::TraceContextExt as _;
use opentelemetry_sdk::propagation::TraceContextPropagator;
use serde_json::Value;
use tokio::sync::{Notify, watch};
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt as _;

const OUTBOX_WAKE_CHANNEL: &str = "chirper:outbox:wake";
const MAX_ATTEMPTS: i32 = 3;

static WORKER_NOTIFY: OnceLock<Notify> = OnceLock::new();

fn worker_notify() -> &'static Notify {
    WORKER_NOTIFY.get_or_init(Notify::new)
}

pub fn capture_current_trace_headers() -> (Option<String>, Option<String>, String) {
    let cx = tracing::Span::current().context();
    let mut carrier: HashMap<String, String> = HashMap::new();
    TraceContextPropagator::new().inject_context(&cx, &mut carrier);

    let traceparent = carrier.remove("traceparent").filter(|v| !v.is_empty());
    let tracestate = carrier.remove("tracestate").filter(|v| !v.is_empty());

    let otel_tid = cx.span().span_context().trace_id();
    let trace_id = if otel_tid != opentelemetry::trace::TraceId::INVALID {
        otel_tid.to_string()
    } else if let Some(tp) = traceparent.as_deref() {
        parse_trace_id_from_traceparent(tp).unwrap_or_else(|| "0".repeat(32))
    } else {
        "0".repeat(32)
    };

    (traceparent, tracestate, trace_id)
}

pub fn parse_trace_id_from_traceparent(tp: &str) -> Option<String> {
    let mut parts = tp.split('-');
    let _version = parts.next()?;
    let tid = parts.next()?;
    if tid.len() == 32 && tid.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(tid.to_ascii_lowercase())
    } else {
        None
    }
}

pub async fn insert_outbox_event(
    tx: &mut Transaction<'_, Postgres>,
    chirp_id: i64,
    payload: &Value,
    poison: bool,
    traceparent: Option<&str>,
    tracestate: Option<&str>,
) -> laravel::Result<i64> {
    let row = tx
        .query(
            "INSERT INTO outbox_events (chirp_id, payload, poison, traceparent, tracestate)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id",
        )
        .bind(chirp_id)
        .bind(payload.clone())
        .bind(poison)
        .bind(traceparent.map(str::to_owned))
        .bind(tracestate.map(str::to_owned))
        .insert_returning()
        .await?
        .ok_or_else(|| laravel::Error::msg("missing outbox id"))?;
    Ok(row.try_get("id")?)
}

pub async fn wake_workers() {
    worker_notify().notify_one();
    if let Ok(conn) = redis::default_connection() {
        let _ = conn.publish(OUTBOX_WAKE_CHANNEL, "1").await;
    }
}

#[derive(Debug)]
struct ClaimedOutbox {
    id: i64,
    chirp_id: i64,
    payload: Value,
    poison: bool,
    traceparent: Option<String>,
    tracestate: Option<String>,
    attempts: i32,
}

async fn claim_batch() -> laravel::Result<Vec<ClaimedOutbox>> {
    let poll_span = tracing::debug_span!(target: "laravel::untraced", "outbox.poll");
    let _ = poll_span.set_parent(opentelemetry::Context::new().with_telemetry_suppressed());
    async {
        let pg = db::default_connection()?.typed::<Postgres>()?;
        let rows = pg
            .query(
                "WITH claimed AS (
                    SELECT id
                    FROM outbox_events
                    WHERE (
                        (status = 'pending' AND next_run_at <= NOW())
                        OR (status = 'processing' AND locked_until <= NOW())
                    )
                    ORDER BY id ASC
                    LIMIT 16
                    FOR UPDATE SKIP LOCKED
                 )
                 UPDATE outbox_events o
                 SET status = 'processing',
                     locked_until = NOW() + INTERVAL '1500 milliseconds',
                     attempts = o.attempts + 1,
                     updated_at = NOW()
                 FROM claimed
                 WHERE o.id = claimed.id
                 RETURNING o.id, o.chirp_id, o.payload, o.poison, o.traceparent, o.tracestate, o.attempts",
            )
            .use_write_connection()
            .select()
            .await?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(ClaimedOutbox {
                id: row.try_get("id")?,
                chirp_id: row.try_get("chirp_id")?,
                payload: row.try_get("payload")?,
                poison: row.try_get("poison")?,
                traceparent: row.try_get("traceparent")?,
                tracestate: row.try_get("tracestate")?,
                attempts: row.try_get("attempts")?,
            });
        }
        Ok(out)
    }
    .instrument(poll_span)
    .await
}

async fn process_one(job: ClaimedOutbox) {
    let span = tracing::info_span!(
        target: "chirper::outbox",
        "outbox.process",
        otel.name = "outbox.process",
        otel.kind = "consumer",
        chirp.id = job.chirp_id,
        attempt = job.attempts,
    );

    if let Some(tp) = job.traceparent.as_deref() {
        let mut carrier = HashMap::new();
        carrier.insert("traceparent".to_owned(), tp.to_owned());
        if let Some(ts) = job.tracestate.as_deref() {
            carrier.insert("tracestate".to_owned(), ts.to_owned());
        }
        let parent = TraceContextPropagator::new().extract(&carrier);
        if parent.span().span_context().is_valid() {
            let _ = span.set_parent(parent);
        }
    }

    let resolved_trace_id = {
        let otel_tid = span.context().span().span_context().trace_id();
        if otel_tid != opentelemetry::trace::TraceId::INVALID {
            otel_tid.to_string()
        } else if let Some(tp) = job.traceparent.as_deref() {
            parse_trace_id_from_traceparent(tp).unwrap_or_else(|| "0".repeat(32))
        } else {
            "0".repeat(32)
        }
    };

    async move {
        if job.poison {
            let err_msg = format!(
                "poisonJob: deliberate processing failure on attempt {}",
                job.attempts
            );
            tracing::warn!(outbox_id = job.id, chirp_id = job.chirp_id, attempts = job.attempts, "{err_msg}");
            if let Err(err) = handle_failure(&job, &err_msg).await {
                tracing::error!(error = %err, outbox_id = job.id, "failed updating poison outbox job");
            }
            return;
        }

        if let Err(err) = complete_job(&job, &resolved_trace_id).await {
            tracing::error!(error = %err, outbox_id = job.id, "outbox processing failed");
            let err_msg = err.to_string();
            let _ = handle_failure(&job, &err_msg).await;
        }
    }
    .instrument(span)
    .await;
}

async fn complete_job(job: &ClaimedOutbox, trace_id: &str) -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let mut tx = pg.begin().await?;

    tx.query(
        "INSERT INTO audit_log (chirp_id, status, trace_id, attempts)
         VALUES ($1, 'processed', $2, $3)
         ON CONFLICT (chirp_id) DO NOTHING",
    )
    .bind(job.chirp_id)
    .bind(trace_id)
    .bind(job.attempts)
    .insert()
    .await?;

    tx.query(
        "UPDATE outbox_events
         SET status = 'processed', locked_until = NULL, updated_at = NOW()
         WHERE id = $1",
    )
    .bind(job.id)
    .update()
    .await?;

    tx.commit().await?;
    Ok(())
}

async fn handle_failure(job: &ClaimedOutbox, err_msg: &str) -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    if job.attempts >= MAX_ATTEMPTS {
        let mut tx = pg.begin().await?;
        tx.query(
            "INSERT INTO dead_letter_jobs (outbox_id, chirp_id, attempts, last_error, payload, status)
             VALUES ($1, $2, $3, $4, $5, 'dead_letter')
             ON CONFLICT (outbox_id) DO NOTHING",
        )
        .bind(job.id)
        .bind(job.chirp_id)
        .bind(job.attempts)
        .bind(err_msg)
        .bind(job.payload.clone())
        .insert()
        .await?;

        tx.query(
            "UPDATE outbox_events
             SET status = 'dead_letter', locked_until = NULL, last_error = $2, updated_at = NOW()
             WHERE id = $1",
        )
        .bind(job.id)
        .bind(err_msg)
        .update()
        .await?;

        tx.commit().await?;
    } else {
        pg.query(
            "UPDATE outbox_events
             SET status = 'pending',
                 locked_until = NULL,
                 last_error = $2,
                 next_run_at = NOW() + INTERVAL '50 milliseconds',
                 updated_at = NOW()
             WHERE id = $1",
        )
        .bind(job.id)
        .bind(err_msg)
        .update()
        .await?;
    }
    Ok(())
}

pub async fn run_worker(mut shutdown: watch::Receiver<bool>) {
    // Spawn lightweight Redis pubsub waker to trigger immediate outbox polling across replicas
    let mut sub_shutdown = shutdown.clone();
    laravel::task::spawn(async move {
        loop {
            if *sub_shutdown.borrow() {
                return;
            }
            let sub = match redis::default_connection() {
                Ok(c) => c.subscribe(OUTBOX_WAKE_CHANNEL).await,
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    continue;
                }
            };
            match sub {
                Ok(mut stream) => loop {
                    tokio::select! {
                        biased;
                        _ = sub_shutdown.changed() => {
                            if *sub_shutdown.borrow() {
                                return;
                            }
                        }
                        msg = stream.next() => {
                            if msg.is_some() {
                                worker_notify().notify_one();
                            } else {
                                break;
                            }
                        }
                    }
                },
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            }
        }
    });

    let mut interval = tokio::time::interval(Duration::from_millis(250));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if *shutdown.borrow() {
            return;
        }

        loop {
            if *shutdown.borrow() {
                return;
            }
            match claim_batch().await {
                Ok(batch) if batch.is_empty() => break,
                Ok(batch) => {
                    for job in batch {
                        process_one(job).await;
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "outbox claim batch error");
                    break;
                }
            }
        }

        tokio::select! {
            biased;
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    return;
                }
            }
            _ = worker_notify().notified() => {}
            _ = interval.tick() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::parse_trace_id_from_traceparent;

    #[test]
    fn extracts_lowercase_trace_id_from_w3c_traceparent() {
        let tid = parse_trace_id_from_traceparent(
            "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        );
        assert_eq!(tid.as_deref(), Some("4bf92f3577b34da6a3ce929d0e0e4736"));
        assert!(parse_trace_id_from_traceparent("invalid").is_none());
    }
}
