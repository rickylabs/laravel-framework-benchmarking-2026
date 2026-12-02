use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use laravel::axum::http::{HeaderMap, StatusCode};
use laravel::http::{IntoResponse, Json, Response};
use laravel::redis;
use notify::{Config as NotifyConfig, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use crate::errors::ApiError;

const DEDUPE_LUA: &str = r#"
if redis.call('SET', KEYS[1], '1', 'EX', 3600, 'NX') then
    return 1
end
return 0
"#;

const CRON_TICK_LUA: &str = r#"
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', 60000) then
    local added = redis.call('SADD', KEYS[3], ARGV[2])
    if added == 0 then
        redis.call('INCR', KEYS[4])
    end
    redis.call('INCR', KEYS[2])
    return 1
end
return 0
"#;

const CRON_STATS_LUA: &str = r#"
local total = tonumber(redis.call('GET', KEYS[1]) or '0')
local distinct = redis.call('SCARD', KEYS[2])
local dup = tonumber(redis.call('GET', KEYS[3]) or '0')
return {total, distinct, dup}
"#;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookAckResponse {
    pub accepted: bool,
    pub delivery_id: String,
    pub duplicate: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatcherBurstRequest {
    files: Option<usize>,
    mutations: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatcherBurstResponse {
    pub started: bool,
    pub files: usize,
    pub mutations: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatcherStatsResponse {
    pub watch_dir: String,
    pub mutations_issued: u64,
    pub events_seen: u64,
    pub coalesced_count: u64,
    pub p50_ms: f64,
    pub p99_ms: f64,
    pub settled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JitterStats {
    pub p50: f64,
    pub p99: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CronStatsResponse {
    pub replica_id: String,
    pub local_executions: i64,
    pub total_cluster_executions: i64,
    pub distinct_ticks: i64,
    pub duplicate_tick_executions: i64,
    pub jitter_ms: JitterStats,
}

struct S6State {
    webhook_secret: Vec<u8>,
    watch_dir: PathBuf,
    cron_interval_ms: u64,
    replica_id: String,
    burst_epoch: AtomicU64,
    in_flight_bursts: AtomicU64,
    mutations_issued: AtomicU64,
    events_seen: AtomicU64,
    coalesced_count: AtomicU64,
    settled: AtomicBool,
    last_burst_done_ms: AtomicU64,
    watcher_latencies_ms: Mutex<Vec<f64>>,
    event_tx: mpsc::UnboundedSender<(u64, PathBuf, Instant)>,
    event_rx: Mutex<Option<mpsc::UnboundedReceiver<(u64, PathBuf, Instant)>>>,
    local_cron_executions: AtomicI64,
    cron_jitter_ms: Mutex<Vec<f64>>,
}

static S6_STATE: OnceLock<S6State> = OnceLock::new();

fn state() -> &'static S6State {
    S6_STATE.get_or_init(|| {
        let webhook_secret = std::env::var("WEBHOOK_SECRET")
            .unwrap_or_else(|_| "wave3-webhook-secret".to_owned())
            .into_bytes();
        let watch_dir = std::env::var("WATCH_DIR")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "/tmp/wave3-watch".to_owned());
        let cron_interval_ms = std::env::var("CRON_INTERVAL_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v >= 50)
            .unwrap_or(500);
        let replica_id = std::env::var("REPLICA_ID")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var("HOSTNAME").ok().filter(|v| !v.is_empty()))
            .unwrap_or_else(|| format!("rust-{}", Uuid::new_v4()));

        let (event_tx, event_rx) = mpsc::unbounded_channel();

        S6State {
            webhook_secret,
            watch_dir: PathBuf::from(watch_dir),
            cron_interval_ms,
            replica_id,
            burst_epoch: AtomicU64::new(0),
            in_flight_bursts: AtomicU64::new(0),
            mutations_issued: AtomicU64::new(0),
            events_seen: AtomicU64::new(0),
            coalesced_count: AtomicU64::new(0),
            settled: AtomicBool::new(false),
            last_burst_done_ms: AtomicU64::new(0),
            watcher_latencies_ms: Mutex::new(Vec::new()),
            event_tx,
            event_rx: Mutex::new(Some(event_rx)),
            local_cron_executions: AtomicI64::new(0),
            cron_jitter_ms: Mutex::new(Vec::new()),
        }
    })
}

pub fn init() -> laravel::Result<()> {
    let st = state();
    std::fs::create_dir_all(&st.watch_dir)
        .map_err(|err| laravel::Error::msg(format!("failed creating WATCH_DIR: {err}")))?;
    Ok(())
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn unix_now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

fn hmac_sha256(secret: &[u8], payload: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if secret.len() > 64 {
        let hashed = Sha256::digest(secret);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(payload);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = hex_nibble(bytes[2 * i])?;
        let lo = hex_nibble(bytes[2 * i + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percentile_ms(values: &[f64], pct: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let idx = (((pct / 100.0) * (sorted.len() - 1) as f64).round() as usize)
        .min(sorted.len() - 1);
    (sorted[idx] * 1000.0).round() / 1000.0
}

pub async fn webhook_ingest(headers: HeaderMap, body: Bytes) -> Result<Response, ApiError> {
    let st = state();

    let sig_hdr = headers
        .get("x-signature-256")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .ok_or_else(|| ApiError::Unauthorized("missing X-Signature-256 header".to_owned()))?;

    let hex_part = sig_hdr
        .strip_prefix("sha256=")
        .ok_or_else(|| ApiError::Unauthorized("invalid X-Signature-256 format".to_owned()))?;
    let provided = decode_hex_32(hex_part)
        .ok_or_else(|| ApiError::Unauthorized("malformed X-Signature-256 digest".to_owned()))?;

    let ts_raw = headers
        .get("x-timestamp")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .ok_or_else(|| ApiError::Unauthorized("missing X-Timestamp header".to_owned()))?;
    let ts: i64 = ts_raw
        .parse()
        .map_err(|_| ApiError::Unauthorized("invalid X-Timestamp header".to_owned()))?;

    let now_secs = unix_now_secs();
    if (now_secs - ts).abs() > 60 {
        return Err(ApiError::Unauthorized("stale X-Timestamp".to_owned()));
    }

    let delivery_id = headers
        .get("x-delivery-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::Unauthorized("missing X-Delivery-Id header".to_owned()))?
        .to_owned();

    let expected = hmac_sha256(&st.webhook_secret, &body);
    if !bool::from(expected.ct_eq(&provided)) {
        return Err(ApiError::Unauthorized("signature mismatch".to_owned()));
    }

    let conn = redis::default_connection().map_err(ApiError::internal)?;
    let dedupe_key = format!("s6:dlv:{delivery_id}");
    let inserted: i64 = conn
        .eval(DEDUPE_LUA)
        .key(dedupe_key)
        .await
        .map_err(ApiError::internal)?;

    if inserted == 1 {
        Ok((
            StatusCode::ACCEPTED,
            Json(WebhookAckResponse {
                accepted: true,
                delivery_id,
                duplicate: false,
            }),
        )
            .into_response())
    } else {
        Ok((
            StatusCode::OK,
            Json(WebhookAckResponse {
                accepted: true,
                delivery_id,
                duplicate: true,
            }),
        )
            .into_response())
    }
}

pub async fn watchers_burst(body: Bytes) -> Result<Response, ApiError> {
    let st = state();

    let parsed: WatcherBurstRequest = if body.is_empty() {
        WatcherBurstRequest {
            files: None,
            mutations: None,
        }
    } else {
        serde_json::from_slice(&body)?
    };

    let files = parsed.files.unwrap_or(50).clamp(1, 500);
    let mutations = parsed.mutations.unwrap_or(1000).clamp(1, 50_000);

    let epoch = st.burst_epoch.fetch_add(1, Ordering::AcqRel) + 1;
    st.in_flight_bursts.fetch_add(1, Ordering::AcqRel);
    st.settled.store(false, Ordering::Release);
    st.mutations_issued
        .store(u64::try_from(mutations).unwrap_or(u64::MAX), Ordering::Release);
    st.events_seen.store(0, Ordering::Release);
    st.coalesced_count.store(0, Ordering::Release);
    st.last_burst_done_ms.store(0, Ordering::Release);
    if let Ok(mut guard) = st.watcher_latencies_ms.lock() {
        guard.clear();
    }

    let watch_dir = st.watch_dir.clone();
    laravel::task::spawn(async move {
        let res = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            std::fs::create_dir_all(&watch_dir)?;
            let paths: Vec<PathBuf> = (0..files)
                .map(|idx| watch_dir.join(format!("file-{idx:03}.txt")))
                .collect();

            for idx in 0..mutations {
                let target = &paths[idx % files];
                std::fs::write(target, format!("mutation={idx}\n"))?;
            }
            Ok(())
        })
        .await;

        match res {
            Err(err) => {
                tracing::error!(error = %err, epoch, "watcher burst task panicked");
            }
            Ok(Err(err)) => {
                tracing::error!(error = %err, epoch, "watcher burst io failed");
            }
            Ok(Ok(())) => {}
        }

        let st = state();
        st.last_burst_done_ms
            .store(unix_now_ms(), Ordering::Release);
        st.in_flight_bursts.fetch_sub(1, Ordering::AcqRel);
    });

    Ok((
        StatusCode::ACCEPTED,
        Json(WatcherBurstResponse {
            started: true,
            files,
            mutations,
        }),
    )
        .into_response())
}

pub async fn watchers_stats() -> Json<WatcherStatsResponse> {
    let st = state();
    let (p50_ms, p99_ms) = match st.watcher_latencies_ms.lock() {
        Ok(guard) => (percentile_ms(&guard, 50.0), percentile_ms(&guard, 99.0)),
        Err(_) => (0.0, 0.0),
    };

    Json(WatcherStatsResponse {
        watch_dir: st.watch_dir.to_string_lossy().into_owned(),
        mutations_issued: st.mutations_issued.load(Ordering::Acquire),
        events_seen: st.events_seen.load(Ordering::Acquire),
        coalesced_count: st.coalesced_count.load(Ordering::Acquire),
        p50_ms,
        p99_ms,
        settled: st.settled.load(Ordering::Acquire),
    })
}

pub async fn run_watcher_loop(mut shutdown_rx: watch::Receiver<bool>) {
    let st = state();
    if let Err(err) = std::fs::create_dir_all(&st.watch_dir) {
        tracing::error!(error = %err, "failed creating watch_dir in watcher loop");
        return;
    }

    let Some(mut event_rx) = st.event_rx.lock().ok().and_then(|mut g| g.take()) else {
        tracing::error!("watcher event receiver already taken");
        return;
    };

    let tx = st.event_tx.clone();
    let watch_dir_copy = st.watch_dir.clone();
    let mut watcher = match RecommendedWatcher::new(
        move |res: notify::Result<notify::Event>| {
            let Ok(event) = res else {
                return;
            };
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }
            let st = state();
            let epoch = st.burst_epoch.load(Ordering::Acquire);
            if epoch == 0 {
                return;
            }
            let now = Instant::now();
            for path in event.paths {
                if path == watch_dir_copy {
                    continue;
                }
                let _ = tx.send((epoch, path, now));
            }
        },
        NotifyConfig::default(),
    ) {
        Ok(w) => w,
        Err(err) => {
            tracing::error!(error = %err, "failed creating notify watcher");
            return;
        }
    };

    if let Err(err) = watcher.watch(&st.watch_dir, RecursiveMode::NonRecursive) {
        tracing::error!(error = %err, "failed watching WATCH_DIR");
        return;
    }

    let debounce = Duration::from_millis(35);
    let mut active_epoch = st.burst_epoch.load(Ordering::Acquire);
    let mut pending: HashMap<PathBuf, (Instant, Instant)> = HashMap::new();

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        let current_epoch = st.burst_epoch.load(Ordering::Acquire);
        if current_epoch != active_epoch {
            pending.clear();
            active_epoch = current_epoch;
        }

        while let Ok((ev_epoch, path, seen_at)) = event_rx.try_recv() {
            let latest_epoch = st.burst_epoch.load(Ordering::Acquire);
            if ev_epoch != latest_epoch {
                continue;
            }
            if active_epoch != latest_epoch {
                pending.clear();
                active_epoch = latest_epoch;
            }
            st.events_seen.fetch_add(1, Ordering::Relaxed);
            pending
                .entry(path)
                .and_modify(|(_, last)| *last = seen_at)
                .or_insert((seen_at, seen_at));
        }

        let now = Instant::now();
        let mut flushed_latencies = Vec::new();
        pending.retain(|_, (first_seen, last_seen)| {
            if now.saturating_duration_since(*last_seen) >= debounce {
                let elapsed_ms = now.saturating_duration_since(*first_seen).as_secs_f64() * 1000.0;
                flushed_latencies.push(elapsed_ms);
                false
            } else {
                true
            }
        });

        if !flushed_latencies.is_empty() {
            let count = u64::try_from(flushed_latencies.len()).unwrap_or(0);
            st.coalesced_count.fetch_add(count, Ordering::Relaxed);
            if let Ok(mut guard) = st.watcher_latencies_ms.lock() {
                guard.extend(flushed_latencies);
            }
        }

        if active_epoch > 0
            && pending.is_empty()
            && st.in_flight_bursts.load(Ordering::Acquire) == 0
            && st.coalesced_count.load(Ordering::Acquire) > 0
        {
            let done_ms = st.last_burst_done_ms.load(Ordering::Acquire);
            if done_ms > 0 && unix_now_ms().saturating_sub(done_ms) >= 80 {
                st.settled.store(true, Ordering::Release);
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(10)) => {}
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }

    drop(watcher);
}

pub async fn run_cron_loop(mut shutdown_rx: watch::Receiver<bool>) {
    let st = state();
    let interval_ms = st.cron_interval_ms;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        let now_ms = unix_now_ms();
        let next_slot = (now_ms / interval_ms) + 1;
        let target_ms = next_slot * interval_ms;
        let wait_ms = target_ms.saturating_sub(now_ms).max(1);

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
        }

        let woken_ms = unix_now_ms();
        let jitter_ms = (woken_ms as f64 - target_ms as f64).abs();

        let lock_key = format!("s6:cron:lock:{next_slot}");
        let slot_arg = next_slot.to_string();

        let Ok(conn) = redis::default_connection() else {
            continue;
        };

        match conn
            .eval(CRON_TICK_LUA)
            .key(lock_key)
            .key("s6:cron:total")
            .key("s6:cron:ticks")
            .key("s6:cron:dup")
            .arg(st.replica_id.clone())
            .arg(slot_arg)
            .await
        {
            Ok(won) => {
                let won_val: i64 = won;
                if won_val == 1 {
                    st.local_cron_executions.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut guard) = st.cron_jitter_ms.lock() {
                        guard.push(jitter_ms);
                    }
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, slot = next_slot, "cron redis lock failed");
            }
        }
    }
}

pub async fn cron_stats() -> Result<Json<CronStatsResponse>, ApiError> {
    let st = state();
    let conn = redis::default_connection().map_err(ApiError::internal)?;
    let counts: Vec<i64> = conn
        .eval(CRON_STATS_LUA)
        .key("s6:cron:total")
        .key("s6:cron:ticks")
        .key("s6:cron:dup")
        .await
        .map_err(ApiError::internal)?;

    let total_cluster_executions = counts.first().copied().unwrap_or(0);
    let distinct_ticks = counts.get(1).copied().unwrap_or(0);
    let duplicate_tick_executions = counts.get(2).copied().unwrap_or(0);

    let (p50, p99) = match st.cron_jitter_ms.lock() {
        Ok(guard) => (percentile_ms(&guard, 50.0), percentile_ms(&guard, 99.0)),
        Err(_) => (0.0, 0.0),
    };

    Ok(Json(CronStatsResponse {
        replica_id: st.replica_id.clone(),
        local_executions: st.local_cron_executions.load(Ordering::Acquire),
        total_cluster_executions,
        distinct_ticks,
        duplicate_tick_executions,
        jitter_ms: JitterStats { p50, p99 },
    }))
}
