use std::collections::{HashSet, VecDeque};
use std::convert::Infallible;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::Duration;

use bytes::Bytes;
use futures_util::stream;
use laravel::axum::body::Body;
use laravel::axum::http::{HeaderMap, StatusCode, Uri, header};
use laravel::http::{IntoResponse, Json, Response};
use laravel::redis;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::errors::ApiError;

const DEFAULT_MAX_BUFFER: usize = 10_000;
const REVOCATION_CHANNEL: &str = "wave1:s7:revoked";

#[derive(Clone)]
struct StreamEvent {
    seq: i64,
    frame: Bytes,
}

struct StreamBroker {
    max_buffer: usize,
    subscribers: AtomicI64,
    published: AtomicI64,
    last_seq: AtomicI64,
    buffer: Mutex<VecDeque<StreamEvent>>,
    revoked: RwLock<HashSet<String>>,
    live_tx: broadcast::Sender<StreamEvent>,
    rev_tx: broadcast::Sender<String>,
}

static BROKER: OnceLock<StreamBroker> = OnceLock::new();

fn broker() -> &'static StreamBroker {
    BROKER.get_or_init(|| {
        let max_buffer = std::env::var("STREAM_MAX_BUFFER")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(DEFAULT_MAX_BUFFER);
        let cap = max_buffer.max(2048);
        let (live_tx, _) = broadcast::channel(cap);
        let (rev_tx, _) = broadcast::channel(1024);
        StreamBroker {
            max_buffer,
            subscribers: AtomicI64::new(0),
            published: AtomicI64::new(0),
            last_seq: AtomicI64::new(0),
            buffer: Mutex::new(VecDeque::with_capacity(max_buffer.min(2048))),
            revoked: RwLock::new(HashSet::new()),
            live_tx,
            rev_tx,
        }
    })
}

pub fn init() {
    let _ = broker();
}

struct SubscriberGuard;

impl SubscriberGuard {
    fn enter() -> Self {
        broker().subscribers.fetch_add(1, Ordering::Relaxed);
        Self
    }
}

impl Drop for SubscriberGuard {
    fn drop(&mut self) {
        broker().subscribers.fetch_sub(1, Ordering::Relaxed);
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex_str, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(uri: &Uri, name: &str) -> Option<String> {
    let q = uri.query()?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == name
        {
            let decoded = percent_decode(v);
            if !decoded.is_empty() {
                return Some(decoded);
            }
        }
    }
    None
}

fn extract_token(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    if let Some(tok) = query_param(uri, "token") {
        return Some(tok);
    }
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| {
            let trimmed = raw.trim();
            trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn extract_after(headers: &HeaderMap, uri: &Uri) -> Option<i64> {
    if let Some(last_id) = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .and_then(|s| s.parse::<i64>().ok())
    {
        return Some(last_id);
    }
    query_param(uri, "after").and_then(|s| s.parse::<i64>().ok())
}

fn is_revoked(token: &str) -> bool {
    broker()
        .revoked
        .read()
        .map(|set| set.contains(token))
        .unwrap_or(false)
}

struct StreamLoopState {
    _guard: SubscriberGuard,
    token: String,
    sent_connected: bool,
    pending: VecDeque<Bytes>,
    cursor: i64,
    live_rx: broadcast::Receiver<StreamEvent>,
    rev_rx: broadcast::Receiver<String>,
    keepalive: tokio::time::Interval,
}

pub async fn stream(headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    let token = extract_token(&headers, &uri)
        .ok_or_else(|| ApiError::Unauthorized("missing token".to_owned()))?;
    if is_revoked(&token) {
        return Err(ApiError::Unauthorized("token revoked".to_owned()));
    }

    let b = broker();
    let live_rx = b.live_tx.subscribe();
    let rev_rx = b.rev_tx.subscribe();
    let after = extract_after(&headers, &uri);

    let (cursor, pending) = {
        let guard = b.buffer.lock().expect("stream buffer mutex");
        if let Some(after_seq) = after {
            let mut q = VecDeque::new();
            let mut max_seq = after_seq;
            for ev in guard.iter() {
                if ev.seq > after_seq {
                    q.push_back(ev.frame.clone());
                    max_seq = ev.seq;
                }
            }
            (max_seq, q)
        } else {
            (b.last_seq.load(Ordering::Acquire), VecDeque::new())
        }
    };

    // Re-check revocation after subscribing to rev_rx to close the subscribe/revoke race.
    if is_revoked(&token) {
        return Err(ApiError::Unauthorized("token revoked".to_owned()));
    }

    let sub_guard = SubscriberGuard::enter();
    let mut keepalive = tokio::time::interval(Duration::from_secs(15));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    keepalive.tick().await;

    let loop_state = StreamLoopState {
        _guard: sub_guard,
        token,
        sent_connected: false,
        pending,
        cursor,
        live_rx,
        rev_rx,
        keepalive,
    };

    let body_stream = stream::unfold(loop_state, |mut st| async move {
        if !st.sent_connected {
            st.sent_connected = true;
            return Some((
                Ok::<Bytes, Infallible>(Bytes::from_static(b": connected\n\n")),
                st,
            ));
        }

        loop {
            if let Some(frame) = st.pending.pop_front() {
                return Some((Ok::<Bytes, Infallible>(frame), st));
            }

            if is_revoked(&st.token) {
                return None;
            }

            tokio::select! {
                biased;
                rev = st.rev_rx.recv() => {
                    match rev {
                        Ok(revoked_tok) if revoked_tok == st.token => return None,
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            if is_revoked(&st.token) {
                                return None;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
                ev = st.live_rx.recv() => {
                    match ev {
                        Ok(item) => {
                            if item.seq > st.cursor {
                                st.cursor = item.seq;
                                return Some((Ok::<Bytes, Infallible>(item.frame), st));
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let guard = broker().buffer.lock().expect("stream buffer mutex");
                            for item in guard.iter() {
                                if item.seq > st.cursor {
                                    st.cursor = item.seq;
                                    st.pending.push_back(item.frame.clone());
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
                _ = st.keepalive.tick() => {
                    return Some((
                        Ok::<Bytes, Infallible>(Bytes::from_static(b": keepalive\n\n")),
                        st,
                    ));
                }
            }
        }
    });

    let http_res = laravel::axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("connection", "keep-alive")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body_stream))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

#[derive(Debug, Default, Deserialize)]
struct PublishRequest {
    count: Option<usize>,
    payload: Option<Value>,
}

#[derive(Serialize)]
struct PublishResponse {
    published: usize,
    #[serde(rename = "firstSeq")]
    first_seq: i64,
    #[serde(rename = "lastSeq")]
    last_seq: i64,
}

pub async fn publish(body: Bytes) -> Result<Response, ApiError> {
    let req: PublishRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        PublishRequest::default()
    } else {
        serde_json::from_slice(&body)?
    };
    let count = req.count.unwrap_or(1).clamp(1, 5000);
    let payload = req.payload.unwrap_or(Value::Null);
    let payload_str = serde_json::to_string(&payload)?;

    let b = broker();
    let mut events = Vec::with_capacity(count);
    let first_seq;
    let last_seq;
    {
        let mut guard = b.buffer.lock().expect("stream buffer mutex");
        let start = b.last_seq.load(Ordering::Relaxed) + 1;
        first_seq = start;
        for idx in 0..count {
            let seq = start + idx as i64;
            let frame = Bytes::from(format!(
                "id: {seq}\ndata: {{\"seq\":{seq},\"payload\":{payload_str}}}\n\n"
            ));
            let ev = StreamEvent { seq, frame };
            if guard.len() >= b.max_buffer {
                guard.pop_front();
            }
            guard.push_back(ev.clone());
            events.push(ev);
        }
        last_seq = start + count as i64 - 1;
        b.last_seq.store(last_seq, Ordering::Release);
    }

    b.published.fetch_add(count as i64, Ordering::Relaxed);
    for ev in events {
        let _ = b.live_tx.send(ev);
    }

    Ok(Json(PublishResponse {
        published: count,
        first_seq,
        last_seq,
    })
    .into_response())
}

#[derive(Debug, Deserialize)]
struct RevokeRequest {
    token: String,
}

#[derive(Serialize)]
struct RevokeResponse {
    revoked: bool,
    token: String,
}

pub async fn revoke(body: Bytes) -> Result<Response, ApiError> {
    let req: RevokeRequest = serde_json::from_slice(&body)?;
    let token = req.token.trim().to_owned();
    if token.is_empty() {
        return Err(ApiError::Validation("token is required".to_owned()));
    }

    let b = broker();
    {
        let mut guard = b.revoked.write().expect("revoked set rwlock");
        guard.insert(token.clone());
    }
    let _ = b.rev_tx.send(token.clone());

    if std::env::var("REDIS_URL")
        .ok()
        .is_some_and(|v| !v.is_empty())
    {
        let tok_copy = token.clone();
        laravel::task::spawn(async move {
            if let Ok(conn) = redis::default_connection() {
                let _ = conn.publish(REVOCATION_CHANNEL, &tok_copy).await;
            }
        });
    }

    Ok(Json(RevokeResponse {
        revoked: true,
        token,
    })
    .into_response())
}

#[derive(Serialize)]
pub struct StatsResponse {
    subscribers: i64,
    published: i64,
    #[serde(rename = "lastSeq")]
    last_seq: i64,
    #[serde(rename = "revokedCount")]
    revoked_count: usize,
}

pub async fn stats() -> Json<StatsResponse> {
    let b = broker();
    let revoked_count = b.revoked.read().map(|g| g.len()).unwrap_or(0);
    Json(StatsResponse {
        subscribers: b.subscribers.load(Ordering::Relaxed),
        published: b.published.load(Ordering::Relaxed),
        last_seq: b.last_seq.load(Ordering::Acquire),
        revoked_count,
    })
}
