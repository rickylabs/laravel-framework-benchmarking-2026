use std::sync::OnceLock;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};

use bytes::Bytes;
use laravel::http::{Json, Response, IntoResponse};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

use crate::errors::ApiError;

const DEFAULT_ITERATIONS: u32 = 2_000_000;
const DEFAULT_DELAY_MS: u64 = 10;

struct WorkerState {
    mode: String,
    pool_limit: Option<Semaphore>,
    cpu_completed: AtomicI64,
    io_completed: AtomicI64,
    active_workers: AtomicI64,
}

static STATE: OnceLock<WorkerState> = OnceLock::new();

fn state() -> &'static WorkerState {
    STATE.get_or_init(|| {
        let mode = std::env::var("WORKER_MODE")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "native-pool".to_owned());
        let pool_size = std::env::var("WORKER_POOL_SIZE")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(4);
        let pool_limit = if mode.eq_ignore_ascii_case("in-process") {
            None
        } else {
            Some(Semaphore::new(pool_size))
        };
        WorkerState {
            mode,
            pool_limit,
            cpu_completed: AtomicI64::new(0),
            io_completed: AtomicI64::new(0),
            active_workers: AtomicI64::new(0),
        }
    })
}

#[derive(Debug, Default, Deserialize)]
struct CpuRequest {
    iterations: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
struct IoRequest {
    #[serde(rename = "delayMs")]
    delay_ms: Option<u64>,
}

#[derive(Serialize)]
struct CpuResponse<'a> {
    ok: bool,
    mode: &'a str,
    iterations: u32,
    digest: u32,
    #[serde(rename = "durationMs")]
    duration_ms: f64,
}

#[derive(Serialize)]
struct IoResponse {
    ok: bool,
    #[serde(rename = "delayMs")]
    delay_ms: u64,
    #[serde(rename = "durationMs")]
    duration_ms: f64,
}

#[derive(Serialize)]
pub struct StatsResponse<'a> {
    #[serde(rename = "cpuCompleted")]
    cpu_completed: i64,
    #[serde(rename = "ioCompleted")]
    io_completed: i64,
    #[serde(rename = "activeWorkers")]
    active_workers: i64,
    #[serde(rename = "workerMode")]
    worker_mode: &'a str,
}

#[inline(never)]
pub fn cpu_kernel(iterations: u32) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for i in 0..iterations {
        h ^= i;
        h = h.wrapping_mul(0x0100_0193);
        h ^= h >> 13;
    }
    h
}

pub async fn run_cpu(body: Bytes) -> Result<Response, ApiError> {
    let req: CpuRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        CpuRequest::default()
    } else {
        serde_json::from_slice(&body)?
    };
    let iterations = req
        .iterations
        .map(|v| u32::try_from(v).unwrap_or(u32::MAX))
        .unwrap_or(DEFAULT_ITERATIONS);

    let st = state();
    let (digest, duration_ms) = if let Some(sem) = &st.pool_limit {
        let _permit = sem
            .acquire()
            .await
            .map_err(|_| ApiError::Internal("worker pool closed".to_owned()))?;
        tokio::task::spawn_blocking(move || {
            let st = state();
            st.active_workers.fetch_add(1, Ordering::Relaxed);
            let t0 = Instant::now();
            let digest = cpu_kernel(iterations);
            let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
            st.active_workers.fetch_sub(1, Ordering::Relaxed);
            st.cpu_completed.fetch_add(1, Ordering::Relaxed);
            (digest, duration_ms)
        })
        .await
        .map_err(ApiError::internal)?
    } else {
        st.active_workers.fetch_add(1, Ordering::Relaxed);
        let t0 = Instant::now();
        let digest = cpu_kernel(iterations);
        let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
        st.active_workers.fetch_sub(1, Ordering::Relaxed);
        st.cpu_completed.fetch_add(1, Ordering::Relaxed);
        (digest, duration_ms)
    };

    Ok(Json(CpuResponse {
        ok: true,
        mode: &st.mode,
        iterations,
        digest,
        duration_ms,
    })
    .into_response())
}

pub async fn run_io(body: Bytes) -> Result<Response, ApiError> {
    let req: IoRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        IoRequest::default()
    } else {
        serde_json::from_slice(&body)?
    };
    let delay_ms = req.delay_ms.unwrap_or(DEFAULT_DELAY_MS);

    let st = state();
    st.active_workers.fetch_add(1, Ordering::Relaxed);
    let t0 = Instant::now();
    if delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
    st.active_workers.fetch_sub(1, Ordering::Relaxed);
    st.io_completed.fetch_add(1, Ordering::Relaxed);

    Ok(Json(IoResponse {
        ok: true,
        delay_ms,
        duration_ms,
    })
    .into_response())
}

pub async fn stats() -> Json<StatsResponse<'static>> {
    let st = state();
    Json(StatsResponse {
        cpu_completed: st.cpu_completed.load(Ordering::Relaxed),
        io_completed: st.io_completed.load(Ordering::Relaxed),
        active_workers: st.active_workers.load(Ordering::Relaxed),
        worker_mode: &st.mode,
    })
}
