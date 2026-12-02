use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use laravel::axum::http::StatusCode;
use laravel::db::{self, sqlx::{Postgres, Row}};
use laravel::http::{IntoResponse, Json, Response};
use laravel::redis;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{Notify, Semaphore, watch};

use crate::errors::ApiError;

#[derive(Clone, Copy, PartialEq, Eq)]
enum QueueBackend {
    Redis,
    Postgres,
}

struct QueueConfig {
    backend: QueueBackend,
    visibility_timeout_ms: i64,
    max_attempts: i32,
    concurrency: usize,
}

static CFG: OnceLock<QueueConfig> = OnceLock::new();
static WORKER_NOTIFY: OnceLock<Notify> = OnceLock::new();

fn config() -> &'static QueueConfig {
    CFG.get_or_init(|| {
        let backend_raw = std::env::var("QUEUE_BACKEND").unwrap_or_else(|_| "redis".to_owned());
        let backend = if backend_raw.eq_ignore_ascii_case("postgres") {
            QueueBackend::Postgres
        } else {
            QueueBackend::Redis
        };
        let visibility_timeout_ms = std::env::var("QUEUE_VISIBILITY_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(1500);
        let max_attempts = std::env::var("QUEUE_MAX_ATTEMPTS")
            .ok()
            .and_then(|v| v.parse::<i32>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(3);
        let concurrency = std::env::var("QUEUE_CONCURRENCY")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(16);
        QueueConfig {
            backend,
            visibility_timeout_ms,
            max_attempts,
            concurrency,
        }
    })
}

fn notify() -> &'static Notify {
    WORKER_NOTIFY.get_or_init(Notify::new)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

const ENQUEUE_LUA: &str = r#"
local id = redis.call('INCR', 's4:seq')
local key = 's4:job:' .. tostring(id)
redis.call('HSET', key,
  'payload', ARGV[1],
  'workMs', ARGV[2],
  'poison', ARGV[3],
  'enqueuedAtMs', ARGV[4],
  'attempts', '0',
  'leaseToken', '0',
  'state', 'pending',
  'lastError', ''
)
redis.call('RPUSH', 's4:ready', tostring(id))
redis.call('INCR', 's4:stat:enqueued')
return id
"#;

const CLAIM_LUA: &str = r#"
local now = tonumber(ARGV[1])
local vis = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])

local due = redis.call('ZRANGEBYSCORE', 's4:delayed', '-inf', now, 'LIMIT', 0, 256)
for _, id in ipairs(due) do
  redis.call('ZREM', 's4:delayed', id)
  redis.call('RPUSH', 's4:ready', id)
end

local expired = redis.call('ZRANGEBYSCORE', 's4:inflight', '-inf', now, 'LIMIT', 0, 256)
for _, id in ipairs(expired) do
  redis.call('ZREM', 's4:inflight', id)
  local key = 's4:job:' .. id
  if redis.call('HGET', key, 'state') == 'processing' then
    redis.call('HSET', key, 'state', 'pending')
    redis.call('RPUSH', 's4:ready', id)
  end
end

local out = {}
local deadline = now + vis
for _ = 1, limit do
  local id = redis.call('LPOP', 's4:ready')
  if not id then
    break
  end
  local key = 's4:job:' .. id
  local attempts = redis.call('HINCRBY', key, 'attempts', 1)
  local tok = redis.call('INCR', 's4:lease_seq')
  redis.call('HSET', key, 'state', 'processing', 'leaseToken', tostring(tok))
  redis.call('ZADD', 's4:inflight', deadline, id)
  local vals = redis.call('HMGET', key, 'payload', 'workMs', 'poison', 'enqueuedAtMs')
  table.insert(out, id)
  table.insert(out, tostring(tok))
  table.insert(out, tostring(attempts))
  table.insert(out, vals[2] or '0')
  table.insert(out, vals[3] or '0')
  table.insert(out, vals[4] or tostring(now))
  table.insert(out, vals[1] or 'null')
end
return out
"#;

const COMPLETE_LUA: &str = r#"
local key = 's4:job:' .. ARGV[1]
if redis.call('HGET', key, 'state') ~= 'processing' then
  return 0
end
if redis.call('HGET', key, 'leaseToken') ~= ARGV[2] then
  return 0
end
redis.call('ZREM', 's4:inflight', ARGV[1])
redis.call('HSET', key, 'state', 'processed')
redis.call('INCR', 's4:stat:processed')
redis.call('RPUSH', 's4:latencies', ARGV[3])
redis.call('LTRIM', 's4:latencies', -4096, -1)
return 1
"#;

const FAIL_LUA: &str = r#"
local key = 's4:job:' .. ARGV[1]
if redis.call('HGET', key, 'state') ~= 'processing' then
  return 0
end
if redis.call('HGET', key, 'leaseToken') ~= ARGV[2] then
  return 0
end
redis.call('ZREM', 's4:inflight', ARGV[1])
if tonumber(ARGV[3]) >= tonumber(ARGV[4]) then
  redis.call('HSET', key, 'state', 'dead_letter', 'lastError', ARGV[6])
  redis.call('RPUSH', 's4:dlq', ARGV[7])
else
  redis.call('HSET', key, 'state', 'pending', 'lastError', ARGV[6])
  redis.call('ZADD', 's4:delayed', tonumber(ARGV[5]), ARGV[1])
end
return 1
"#;

const REDIS_STATS_LUA: &str = r#"
local enq = tonumber(redis.call('GET', 's4:stat:enqueued') or '0')
local proc = tonumber(redis.call('GET', 's4:stat:processed') or '0')
local dlq = tonumber(redis.call('LLEN', 's4:dlq') or '0')
local inflight = tonumber(redis.call('ZCARD', 's4:inflight') or '0')
return { enq, proc, dlq, inflight }
"#;

pub async fn init() -> laravel::Result<()> {
    let cfg = config();
    if cfg.backend == QueueBackend::Postgres {
        let pg = db::default_connection()?.typed::<Postgres>()?;
        pg.query(
            "CREATE TABLE IF NOT EXISTS s4_jobs (
                id BIGSERIAL PRIMARY KEY,
                payload JSONB NOT NULL,
                work_ms INT NOT NULL DEFAULT 0,
                poison BOOLEAN NOT NULL DEFAULT FALSE,
                state TEXT NOT NULL DEFAULT 'pending',
                attempts INT NOT NULL DEFAULT 0,
                lease_token BIGINT NOT NULL DEFAULT 0,
                locked_until TIMESTAMPTZ,
                next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                last_error TEXT,
                enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                completed_at TIMESTAMPTZ,
                latency_ms DOUBLE PRECISION
            )",
        )
        .statement()
        .await?;

        pg.query(
            "CREATE INDEX IF NOT EXISTS idx_s4_jobs_claim
             ON s4_jobs (next_run_at, id)
             WHERE state IN ('pending', 'processing')",
        )
        .statement()
        .await?;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct EnqueueRequest {
    payload: Value,
    #[serde(rename = "workMs")]
    work_ms: Option<i32>,
    poison: Option<bool>,
}

#[derive(Serialize)]
struct EnqueueResponse {
    #[serde(rename = "messageId")]
    message_id: String,
}

#[derive(Serialize)]
pub struct LatencyPercentiles {
    p50: f64,
    p95: f64,
    p99: f64,
}

#[derive(Serialize)]
pub struct StatsResponse {
    enqueued: i64,
    processed: i64,
    #[serde(rename = "deadLettered")]
    dead_lettered: i64,
    #[serde(rename = "inFlight")]
    in_flight: i64,
    #[serde(rename = "latencyMs")]
    latency_ms: LatencyPercentiles,
}

#[derive(Serialize, Deserialize)]
pub struct DlqItem {
    #[serde(rename = "messageId")]
    message_id: String,
    attempts: i32,
    #[serde(rename = "lastError")]
    last_error: String,
    payload: Value,
}

#[derive(Serialize)]
pub struct DlqResponse {
    items: Vec<DlqItem>,
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

fn percentile_sorted(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    let clamped = idx.saturating_sub(1).min(sorted.len() - 1);
    round2(sorted[clamped])
}

pub async fn enqueue(body: Bytes) -> Result<Response, ApiError> {
    let req: EnqueueRequest = serde_json::from_slice(&body)?;
    let work_ms = req.work_ms.unwrap_or(0).max(0);
    let poison = req.poison.unwrap_or(false);

    let message_id = match config().backend {
        QueueBackend::Redis => {
            let conn = redis::default_connection().map_err(ApiError::internal)?;
            let payload_str = serde_json::to_string(&req.payload)?;
            let id: i64 = conn
                .eval(ENQUEUE_LUA)
                .arg(payload_str)
                .arg(work_ms)
                .arg(if poison { "1" } else { "0" })
                .arg(now_ms())
                .await
                .map_err(ApiError::internal)?;
            id.to_string()
        }
        QueueBackend::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let row = pg
                .query(
                    "INSERT INTO s4_jobs (payload, work_ms, poison)
                     VALUES ($1, $2, $3)
                     RETURNING id",
                )
                .bind(req.payload)
                .bind(work_ms)
                .bind(poison)
                .insert_returning()
                .await?
                .ok_or_else(|| ApiError::Internal("insert s4_jobs returned no id".to_owned()))?;
            let id: i64 = row.try_get("id")?;
            id.to_string()
        }
    };

    notify().notify_one();
    Ok((StatusCode::ACCEPTED, Json(EnqueueResponse { message_id })).into_response())
}

pub async fn stats() -> Result<Json<StatsResponse>, ApiError> {
    match config().backend {
        QueueBackend::Redis => {
            let conn = redis::default_connection().map_err(ApiError::internal)?;
            let counts: Vec<i64> = conn
                .eval(REDIS_STATS_LUA)
                .await
                .map_err(ApiError::internal)?;
            let raw_lats: Vec<String> = conn
                .eval("return redis.call('LRANGE', 's4:latencies', 0, -1)")
                .await
                .map_err(ApiError::internal)?;
            let mut lats: Vec<f64> = raw_lats
                .iter()
                .filter_map(|s| s.parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v >= 0.0)
                .collect();
            lats.sort_by(f64::total_cmp);

            Ok(Json(StatsResponse {
                enqueued: counts.first().copied().unwrap_or(0),
                processed: counts.get(1).copied().unwrap_or(0),
                dead_lettered: counts.get(2).copied().unwrap_or(0),
                in_flight: counts.get(3).copied().unwrap_or(0),
                latency_ms: LatencyPercentiles {
                    p50: percentile_sorted(&lats, 50.0),
                    p95: percentile_sorted(&lats, 95.0),
                    p99: percentile_sorted(&lats, 99.0),
                },
            }))
        }
        QueueBackend::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let row = pg
                .query(
                    "SELECT
                        COUNT(*)::bigint AS enqueued,
                        COUNT(*) FILTER (WHERE state = 'processed')::bigint AS processed,
                        COUNT(*) FILTER (WHERE state = 'dead_letter')::bigint AS dead_lettered,
                        COUNT(*) FILTER (WHERE state = 'processing')::bigint AS in_flight,
                        COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE state = 'processed'), 0.0)::double precision AS p50,
                        COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE state = 'processed'), 0.0)::double precision AS p95,
                        COALESCE(percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE state = 'processed'), 0.0)::double precision AS p99
                     FROM s4_jobs",
                )
                .select_one()
                .await?
                .ok_or_else(|| ApiError::Internal("missing s4 stats row".to_owned()))?;

            Ok(Json(StatsResponse {
                enqueued: row.try_get("enqueued")?,
                processed: row.try_get("processed")?,
                dead_lettered: row.try_get("dead_lettered")?,
                in_flight: row.try_get("in_flight")?,
                latency_ms: LatencyPercentiles {
                    p50: round2(row.try_get("p50")?),
                    p95: round2(row.try_get("p95")?),
                    p99: round2(row.try_get("p99")?),
                },
            }))
        }
    }
}

pub async fn dlq() -> Result<Json<DlqResponse>, ApiError> {
    match config().backend {
        QueueBackend::Redis => {
            let conn = redis::default_connection().map_err(ApiError::internal)?;
            let raw_items: Vec<String> = conn
                .eval("return redis.call('LRANGE', 's4:dlq', 0, -1)")
                .await
                .map_err(ApiError::internal)?;
            let items = raw_items
                .into_iter()
                .filter_map(|s| serde_json::from_str::<DlqItem>(&s).ok())
                .collect();
            Ok(Json(DlqResponse { items }))
        }
        QueueBackend::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let rows = pg
                .query(
                    "SELECT id::text AS message_id, attempts, COALESCE(last_error, '') AS last_error, payload
                     FROM s4_jobs
                     WHERE state = 'dead_letter'
                     ORDER BY id ASC",
                )
                .select()
                .await?;
            let mut items = Vec::with_capacity(rows.len());
            for row in rows {
                items.push(DlqItem {
                    message_id: row.try_get("message_id")?,
                    attempts: row.try_get("attempts")?,
                    last_error: row.try_get("last_error")?,
                    payload: row.try_get("payload")?,
                });
            }
            Ok(Json(DlqResponse { items }))
        }
    }
}

struct ClaimedJob {
    id: String,
    lease_token: i64,
    attempts: i32,
    work_ms: u64,
    poison: bool,
    enqueued_at_ms: i64,
    payload: Value,
}

async fn claim_jobs(limit: usize) -> Vec<ClaimedJob> {
    let cfg = config();
    match cfg.backend {
        QueueBackend::Redis => {
            let Ok(conn) = redis::default_connection() else {
                return Vec::new();
            };
            let res: Result<Vec<String>, _> = conn
                .eval(CLAIM_LUA)
                .arg(now_ms())
                .arg(cfg.visibility_timeout_ms)
                .arg(limit as i64)
                .await;
            let Ok(flat) = res else {
                return Vec::new();
            };
            flat.chunks_exact(7)
                .map(|c| ClaimedJob {
                    id: c[0].clone(),
                    lease_token: c[1].parse().unwrap_or(0),
                    attempts: c[2].parse().unwrap_or(1),
                    work_ms: c[3].parse::<u64>().unwrap_or(0),
                    poison: c[4] == "1",
                    enqueued_at_ms: c[5].parse().unwrap_or_else(|_| now_ms()),
                    payload: serde_json::from_str(&c[6]).unwrap_or(Value::Null),
                })
                .collect()
        }
        QueueBackend::Postgres => {
            let Ok(conn) = db::default_connection() else {
                return Vec::new();
            };
            let Ok(pg) = conn.typed::<Postgres>() else {
                return Vec::new();
            };
            let rows = pg
                .query(
                    "WITH claimed AS (
                        SELECT id
                        FROM s4_jobs
                        WHERE (state = 'pending' AND next_run_at <= NOW())
                           OR (state = 'processing' AND locked_until <= NOW())
                        ORDER BY id ASC
                        LIMIT $1
                        FOR UPDATE SKIP LOCKED
                     )
                     UPDATE s4_jobs j
                     SET state = 'processing',
                         attempts = j.attempts + 1,
                         lease_token = j.lease_token + 1,
                         locked_until = NOW() + ($2 * INTERVAL '1 millisecond')
                     FROM claimed
                     WHERE j.id = claimed.id
                     RETURNING j.id, j.lease_token, j.attempts, j.work_ms, j.poison, j.payload",
                )
                .bind(limit as i64)
                .bind(cfg.visibility_timeout_ms)
                .select()
                .await;
            let Ok(rows) = rows else {
                return Vec::new();
            };
            rows.into_iter()
                .filter_map(|r| {
                    let id: i64 = r.try_get("id").ok()?;
                    Some(ClaimedJob {
                        id: id.to_string(),
                        lease_token: r.try_get("lease_token").ok()?,
                        attempts: r.try_get("attempts").ok()?,
                        work_ms: r.try_get::<i32, _>("work_ms").ok()?.max(0) as u64,
                        poison: r.try_get("poison").ok()?,
                        enqueued_at_ms: 0,
                        payload: r.try_get("payload").ok()?,
                    })
                })
                .collect()
        }
    }
}

async fn process_job(job: ClaimedJob) {
    let cfg = config();
    if !job.poison && job.work_ms > 0 {
        tokio::time::sleep(Duration::from_millis(job.work_ms)).await;
    }

    match cfg.backend {
        QueueBackend::Redis => {
            let Ok(conn) = redis::default_connection() else {
                return;
            };
            if job.poison {
                let err_msg = format!("poisonJob: deliberate failure on attempt {}", job.attempts);
                let dlq_json = serde_json::to_string(&DlqItem {
                    message_id: job.id.clone(),
                    attempts: job.attempts,
                    last_error: err_msg.clone(),
                    payload: job.payload,
                })
                .unwrap_or_else(|_| "{}".to_owned());
                let _: Result<i64, _> = conn
                    .eval(FAIL_LUA)
                    .arg(&job.id)
                    .arg(job.lease_token)
                    .arg(job.attempts)
                    .arg(cfg.max_attempts)
                    .arg(now_ms() + 75)
                    .arg(&err_msg)
                    .arg(dlq_json)
                    .await;
            } else {
                let lat_ms = (now_ms() - job.enqueued_at_ms).max(0) as f64;
                let _: Result<i64, _> = conn
                    .eval(COMPLETE_LUA)
                    .arg(&job.id)
                    .arg(job.lease_token)
                    .arg(format!("{lat_ms:.2}"))
                    .await;
            }
        }
        QueueBackend::Postgres => {
            let Ok(conn) = db::default_connection() else {
                return;
            };
            let Ok(pg) = conn.typed::<Postgres>() else {
                return;
            };
            let Ok(id_num) = job.id.parse::<i64>() else {
                return;
            };
            if job.poison {
                let err_msg = format!("poisonJob: deliberate failure on attempt {}", job.attempts);
                if job.attempts >= cfg.max_attempts {
                    let _ = pg
                        .query(
                            "UPDATE s4_jobs
                             SET state = 'dead_letter', locked_until = NULL, last_error = $3
                             WHERE id = $1 AND state = 'processing' AND lease_token = $2",
                        )
                        .bind(id_num)
                        .bind(job.lease_token)
                        .bind(&err_msg)
                        .update()
                        .await;
                } else {
                    let _ = pg
                        .query(
                            "UPDATE s4_jobs
                             SET state = 'pending',
                                 locked_until = NULL,
                                 last_error = $3,
                                 next_run_at = NOW() + INTERVAL '75 milliseconds'
                             WHERE id = $1 AND state = 'processing' AND lease_token = $2",
                        )
                        .bind(id_num)
                        .bind(job.lease_token)
                        .bind(&err_msg)
                        .update()
                        .await;
                }
            } else {
                let _ = pg
                    .query(
                        "UPDATE s4_jobs
                         SET state = 'processed',
                             locked_until = NULL,
                             completed_at = NOW(),
                             latency_ms = GREATEST(0.0, EXTRACT(EPOCH FROM (NOW() - enqueued_at)) * 1000.0)
                         WHERE id = $1 AND state = 'processing' AND lease_token = $2",
                    )
                    .bind(id_num)
                    .bind(job.lease_token)
                    .update()
                    .await;
            }
        }
    }
}

pub async fn run_worker(mut shutdown: watch::Receiver<bool>) {
    let cfg = config();
    let sem = Arc::new(Semaphore::new(cfg.concurrency));

    loop {
        if *shutdown.borrow() {
            return;
        }

        let available = sem.available_permits().min(64);
        if available > 0 {
            let batch = claim_jobs(available).await;
            if !batch.is_empty() {
                for job in batch {
                    let Ok(permit) = sem.clone().acquire_owned().await else {
                        break;
                    };
                    laravel::task::spawn(async move {
                        process_job(job).await;
                        drop(permit);
                        notify().notify_one();
                    });
                }
                continue;
            }
        }

        tokio::select! {
            biased;
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    return;
                }
            }
            _ = notify().notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(25)) => {}
        }
    }
}
