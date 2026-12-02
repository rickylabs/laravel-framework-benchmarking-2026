use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{OnceLock, RwLock};

use bytes::Bytes;
use laravel::axum::extract::Path;
use laravel::axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri, header};
use laravel::http::client::Client;
use laravel::http::{IntoResponse, Json, Response};
use laravel::time::ToSpan;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;

use crate::errors::ApiError;

#[derive(Clone, Serialize, Deserialize)]
pub struct FeedChirp {
    pub id: i64,
    pub text: String,
    #[serde(rename = "authorId")]
    pub author_id: i64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct AuthorStats {
    #[serde(rename = "authorId")]
    pub author_id: i64,
    pub username: String,
    #[serde(rename = "chirpCount")]
    pub chirp_count: i64,
    #[serde(rename = "followersCount")]
    pub followers_count: i64,
    #[serde(rename = "likesTotal")]
    pub likes_total: i64,
}

#[derive(Clone, Serialize)]
pub struct HopInfo {
    pub service: &'static str,
    #[serde(rename = "traceId")]
    pub trace_id: String,
    pub authorized: bool,
}

#[derive(Clone)]
struct CachedDashboard {
    author_stats: AuthorStats,
    feed: Vec<FeedChirp>,
    unread_count: i64,
}

struct BffState {
    mode: String,
    base_url: String,
    tokens: [String; 3],
    cache: RwLock<HashMap<i64, CachedDashboard>>,
    cache_hits: AtomicI64,
    cache_misses: AtomicI64,
    internal_hops: AtomicI64,
    trace_seq: AtomicI64,
    client: Client,
}

static STATE: OnceLock<BffState> = OnceLock::new();

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.to_owned())
}

fn state() -> &'static BffState {
    STATE.get_or_init(|| {
        let mode = env_or("BFF_MODE", "http");
        let port = env_or("PORT", "8000");
        let base_url = format!("http://127.0.0.1:{port}");
        let tokens = [
            env_or("READER_TOKEN", "tok-reader"),
            env_or("WRITER_TOKEN", "tok-writer"),
            env_or("ADMIN_TOKEN", "tok-admin"),
        ];
        BffState {
            mode,
            base_url,
            tokens,
            cache: RwLock::new(HashMap::new()),
            cache_hits: AtomicI64::new(0),
            cache_misses: AtomicI64::new(0),
            internal_hops: AtomicI64::new(0),
            trace_seq: AtomicI64::new(1),
            client: Client::new().timeout(10.seconds()),
        }
    })
}

pub fn init() {
    let _ = state();
}

fn require_bearer<'a>(headers: &'a HeaderMap) -> Result<&'a str, ApiError> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .ok_or_else(|| ApiError::Unauthorized("missing authorization header".to_owned()))?;
    let tok = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::Unauthorized("invalid bearer prefix".to_owned()))?;

    let valid = state()
        .tokens
        .iter()
        .any(|expected| expected.as_bytes().ct_eq(tok.as_bytes()).unwrap_u8() == 1);
    if !valid {
        return Err(ApiError::Unauthorized("invalid bearer token".to_owned()));
    }
    Ok(raw)
}

fn query_param(uri: &Uri, key: &str) -> Option<String> {
    let q = uri.query()?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
            && !v.is_empty()
        {
            return Some(v.to_owned());
        }
    }
    None
}

fn parse_traceparent(headers: &HeaderMap) -> (String, String) {
    if let Some(tp) = headers
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        let mut parts = tp.split('-');
        let _ver = parts.next();
        if let Some(tid) = parts.next()
            && tid.len() == 32
            && tid.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return (tp.to_owned(), tid.to_ascii_lowercase());
        }
    }
    let n = state().trace_seq.fetch_add(1, Ordering::Relaxed) as u64;
    let trace_id = format!("{n:032x}");
    let span_id = format!("{n:016x}");
    (format!("00-{trace_id}-{span_id}-01"), trace_id)
}

fn build_feed(author_id: i64) -> Vec<FeedChirp> {
    (0..20_i64)
        .map(|i| {
            let id = (author_id - 1) * 20 + i + 1;
            FeedChirp {
                id,
                text: format!("Author {author_id} chirp #{id}"),
                author_id,
            }
        })
        .collect()
}

fn build_author_stats(author_id: i64) -> AuthorStats {
    AuthorStats {
        author_id,
        username: format!("author{author_id}"),
        chirp_count: 20,
        followers_count: 100 + author_id * 20,
        likes_total: 500 + author_id * 40,
    }
}

fn build_unread(author_id: i64) -> i64 {
    (author_id % 7) + 2
}

#[derive(Serialize, Deserialize)]
struct InternalFeedPayload {
    items: Vec<FeedChirp>,
    #[serde(rename = "traceId")]
    trace_id: String,
    authorized: bool,
}

#[derive(Serialize, Deserialize)]
struct InternalStatsPayload {
    stats: AuthorStats,
    #[serde(rename = "traceId")]
    trace_id: String,
    authorized: bool,
}

#[derive(Serialize, Deserialize)]
struct InternalUnreadPayload {
    #[serde(rename = "authorId")]
    author_id: i64,
    #[serde(rename = "unreadCount")]
    unread_count: i64,
    #[serde(rename = "traceId")]
    trace_id: String,
    authorized: bool,
}

pub async fn internal_feed(headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    require_bearer(&headers)?;
    let (_, trace_id) = parse_traceparent(&headers);
    let author_id = query_param(&uri, "authorId")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| (1..=10).contains(v))
        .ok_or_else(|| ApiError::Validation("authorId must be 1..10".to_owned()))?;
    Ok(Json(InternalFeedPayload {
        items: build_feed(author_id),
        trace_id,
        authorized: true,
    })
    .into_response())
}

pub async fn internal_author_stats(
    Path(raw_id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_bearer(&headers)?;
    let (_, trace_id) = parse_traceparent(&headers);
    let author_id = raw_id
        .parse::<i64>()
        .ok()
        .filter(|v| (1..=10).contains(v))
        .ok_or_else(|| ApiError::Validation("authorId must be 1..10".to_owned()))?;
    Ok(Json(InternalStatsPayload {
        stats: build_author_stats(author_id),
        trace_id,
        authorized: true,
    })
    .into_response())
}

pub async fn internal_unread(headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    require_bearer(&headers)?;
    let (_, trace_id) = parse_traceparent(&headers);
    let author_id = query_param(&uri, "authorId")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| (1..=10).contains(v))
        .ok_or_else(|| ApiError::Validation("authorId must be 1..10".to_owned()))?;
    Ok(Json(InternalUnreadPayload {
        author_id,
        unread_count: build_unread(author_id),
        trace_id,
        authorized: true,
    })
    .into_response())
}

#[derive(Serialize)]
struct DashboardResponse {
    #[serde(rename = "authorId")]
    author_id: i64,
    mode: String,
    cache: &'static str,
    #[serde(rename = "authorStats")]
    author_stats: AuthorStats,
    feed: Vec<FeedChirp>,
    #[serde(rename = "unreadCount")]
    unread_count: i64,
    traceparent: String,
    hops: Vec<HopInfo>,
}

async fn http_get_json<T: serde::de::DeserializeOwned>(
    path: &str,
    auth: &str,
    traceparent: &str,
) -> Result<T, ApiError> {
    let st = state();
    let res = st
        .client
        .base_url(&st.base_url)
        .get(path)
        .header("authorization", auth)
        .header("traceparent", traceparent)
        .accept_json()
        .send()
        .await
        .map_err(ApiError::internal)?;
    if !res.successful() {
        return Err(ApiError::Internal(format!(
            "internal call {path} failed with status {}",
            res.status()
        )));
    }
    res.json().map_err(ApiError::internal)
}

fn with_cache_header(cache_status: &'static str, body: DashboardResponse) -> Response {
    let mut res = (StatusCode::OK, Json(body)).into_response();
    res.headers_mut().insert(
        HeaderName::from_static("x-cache"),
        HeaderValue::from_static(cache_status),
    );
    res
}

pub async fn dashboard(headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    let auth = require_bearer(&headers)?;
    let author_id = query_param(&uri, "authorId")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| (1..=10).contains(v))
        .ok_or_else(|| ApiError::Validation("authorId must be an integer between 1 and 10".to_owned()))?;

    let bypass = query_param(&uri, "bypassCache").is_some_and(|v| v == "1" || v == "true")
        || headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("no-cache"));

    let (traceparent, trace_id) = parse_traceparent(&headers);
    let st = state();

    if !bypass
        && let Some(cached) = st.cache.read().expect("bff cache rwlock").get(&author_id).cloned()
    {
        st.cache_hits.fetch_add(1, Ordering::Relaxed);
        return Ok(with_cache_header(
            "HIT",
            DashboardResponse {
                author_id,
                mode: st.mode.clone(),
                cache: "HIT",
                author_stats: cached.author_stats,
                feed: cached.feed,
                unread_count: cached.unread_count,
                traceparent,
                hops: vec![
                    HopInfo { service: "feed", trace_id: trace_id.clone(), authorized: true },
                    HopInfo { service: "author-stats", trace_id: trace_id.clone(), authorized: true },
                    HopInfo { service: "notifications", trace_id, authorized: true },
                ],
            },
        ));
    }

    if !bypass {
        st.cache_misses.fetch_add(1, Ordering::Relaxed);
    }
    st.internal_hops.fetch_add(3, Ordering::Relaxed);

    let (feed_res, stats_res, unread_res) = if st.mode.eq_ignore_ascii_case("in-process") {
        let mut inner_headers = HeaderMap::new();
        if let Ok(av) = HeaderValue::from_str(auth) {
            inner_headers.insert(header::AUTHORIZATION, av);
        }
        if let Ok(tv) = HeaderValue::from_str(&traceparent) {
            inner_headers.insert(HeaderName::from_static("traceparent"), tv);
        }
        let f_ok = require_bearer(&inner_headers).is_ok();
        let (_, f_tid) = parse_traceparent(&inner_headers);
        let (_, s_tid) = parse_traceparent(&inner_headers);
        let (_, u_tid) = parse_traceparent(&inner_headers);
        (
            InternalFeedPayload { items: build_feed(author_id), trace_id: f_tid, authorized: f_ok },
            InternalStatsPayload { stats: build_author_stats(author_id), trace_id: s_tid, authorized: f_ok },
            InternalUnreadPayload { author_id, unread_count: build_unread(author_id), trace_id: u_tid, authorized: f_ok },
        )
    } else {
        let p_feed = format!("/internal/feed?authorId={author_id}");
        let p_stats = format!("/internal/authors/{author_id}/stats");
        let p_unread = format!("/internal/notifications/unread?authorId={author_id}");
        let (r1, r2, r3) = tokio::join!(
            http_get_json::<InternalFeedPayload>(&p_feed, auth, &traceparent),
            http_get_json::<InternalStatsPayload>(&p_stats, auth, &traceparent),
            http_get_json::<InternalUnreadPayload>(&p_unread, auth, &traceparent),
        );
        (r1?, r2?, r3?)
    };

    if !bypass {
        let mut guard = st.cache.write().expect("bff cache rwlock");
        guard.insert(
            author_id,
            CachedDashboard {
                author_stats: stats_res.stats.clone(),
                feed: feed_res.items.clone(),
                unread_count: unread_res.unread_count,
            },
        );
    }

    let label = if bypass { "BYPASS" } else { "MISS" };
    Ok(with_cache_header(
        label,
        DashboardResponse {
            author_id,
            mode: st.mode.clone(),
            cache: label,
            author_stats: stats_res.stats,
            feed: feed_res.items,
            unread_count: unread_res.unread_count,
            traceparent,
            hops: vec![
                HopInfo { service: "feed", trace_id: feed_res.trace_id, authorized: feed_res.authorized },
                HopInfo { service: "author-stats", trace_id: stats_res.trace_id, authorized: stats_res.authorized },
                HopInfo { service: "notifications", trace_id: unread_res.trace_id, authorized: unread_res.authorized },
            ],
        },
    ))
}

#[derive(Deserialize)]
struct InvalidateRequest {
    #[serde(rename = "authorId")]
    author_id: i64,
}

#[derive(Serialize)]
pub struct InvalidateResponse {
    pub invalidated: bool,
    #[serde(rename = "authorId")]
    pub author_id: i64,
}

pub async fn invalidate(headers: HeaderMap, body: Bytes) -> Result<Json<InvalidateResponse>, ApiError> {
    require_bearer(&headers)?;
    let req: InvalidateRequest = serde_json::from_slice(&body)?;
    if !(1..=10).contains(&req.author_id) {
        return Err(ApiError::Validation("authorId must be 1..10".to_owned()));
    }
    state()
        .cache
        .write()
        .expect("bff cache rwlock")
        .remove(&req.author_id);
    Ok(Json(InvalidateResponse {
        invalidated: true,
        author_id: req.author_id,
    }))
}

#[derive(Serialize)]
pub struct StatsResponse {
    pub mode: String,
    #[serde(rename = "cacheHits")]
    pub cache_hits: i64,
    #[serde(rename = "cacheMisses")]
    pub cache_misses: i64,
    #[serde(rename = "internalHops")]
    pub internal_hops: i64,
}

pub async fn stats() -> Json<StatsResponse> {
    let st = state();
    Json(StatsResponse {
        mode: st.mode.clone(),
        cache_hits: st.cache_hits.load(Ordering::Relaxed),
        cache_misses: st.cache_misses.load(Ordering::Relaxed),
        internal_hops: st.internal_hops.load(Ordering::Relaxed),
    })
}
