use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use futures_util::stream;
use laravel::axum::body::Body;
use laravel::axum::http::{HeaderMap, StatusCode, Uri, header};
use laravel::http::{Json, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::broadcast;

use crate::errors::ApiError;

const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn b64url_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(n & 0x3f) as usize] as char);
        }
    }
    out
}

fn b64url_val(c: u8) -> Option<u8> {
    match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn b64url_decode(input: &str) -> Option<Vec<u8>> {
    let bytes = input.trim_end_matches('=').as_bytes();
    let rem = bytes.len() % 4;
    if rem == 1 {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    for chunk in bytes.chunks(4) {
        let a = b64url_val(chunk[0])? as u32;
        let b = b64url_val(chunk[1])? as u32;
        let c = match chunk.get(2) {
            Some(&v) => Some(b64url_val(v)? as u32),
            None => None,
        };
        let d = match chunk.get(3) {
            Some(&v) => Some(b64url_val(v)? as u32),
            None => None,
        };
        let n = (a << 18) | (b << 12) | (c.unwrap_or(0) << 6) | d.unwrap_or(0);
        out.push(((n >> 16) & 0xff) as u8);
        if c.is_some() {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if d.is_some() {
            out.push((n & 0xff) as u8);
        }
    }
    Some(out)
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut block_key = [0_u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        block_key[..32].copy_from_slice(&hashed);
    } else {
        block_key[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36_u8; 64];
    let mut opad = [0x5c_u8; 64];
    for i in 0..64 {
        ipad[i] ^= block_key[i];
        opad[i] ^= block_key[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    outer.finalize().into()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Reader,
    Writer,
    Admin,
}

impl Role {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "reader" => Some(Self::Reader),
            "writer" => Some(Self::Writer),
            "admin" => Some(Self::Admin),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Reader => "reader",
            Self::Writer => "writer",
            Self::Admin => "admin",
        }
    }

    fn can_write(self) -> bool {
        matches!(self, Self::Writer | Self::Admin)
    }

    fn is_admin(self) -> bool {
        matches!(self, Self::Admin)
    }
}

#[derive(Clone)]
struct StreamEvent {
    frame: Bytes,
}

struct AuthState {
    reader_token: String,
    writer_token: String,
    admin_token: String,
    auth_secret: Vec<u8>,
    revoked: RwLock<HashSet<String>>,
    rev_tx: broadcast::Sender<String>,
    stream_tx: broadcast::Sender<StreamEvent>,
    seq: AtomicI64,
    jti_seq: AtomicI64,
    authorized_requests: AtomicI64,
    rejected_401: AtomicI64,
    rejected_403: AtomicI64,
    active_streams: AtomicI64,
}

static STATE: OnceLock<AuthState> = OnceLock::new();

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.to_owned())
}

fn state() -> &'static AuthState {
    STATE.get_or_init(|| {
        let (rev_tx, _) = broadcast::channel(1024);
        let (stream_tx, _) = broadcast::channel(1024);
        AuthState {
            reader_token: env_or("READER_TOKEN", "tok-reader"),
            writer_token: env_or("WRITER_TOKEN", "tok-writer"),
            admin_token: env_or("ADMIN_TOKEN", "tok-admin"),
            auth_secret: env_or("AUTH_SECRET", "wave2-s8-benchmark-secret").into_bytes(),
            revoked: RwLock::new(HashSet::new()),
            rev_tx,
            stream_tx,
            seq: AtomicI64::new(0),
            jti_seq: AtomicI64::new(1),
            authorized_requests: AtomicI64::new(0),
            rejected_401: AtomicI64::new(0),
            rejected_403: AtomicI64::new(0),
            active_streams: AtomicI64::new(0),
        }
    })
}

pub fn init() {
    let _ = state();
}

struct StreamGuard;
impl StreamGuard {
    fn enter() -> Self {
        state().active_streams.fetch_add(1, Ordering::Relaxed);
        Self
    }
}
impl Drop for StreamGuard {
    fn drop(&mut self) {
        state().active_streams.fetch_sub(1, Ordering::Relaxed);
    }
}

struct Principal {
    sub: String,
    role: Role,
    token: String,
}

#[derive(Serialize, Deserialize)]
struct JwtClaims {
    sub: String,
    role: String,
    iat: u64,
    jti: i64,
}

fn sign_jwt(sub: &str, role: Role) -> String {
    let st = state();
    let header_b64 = b64url_encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let now_sec = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let jti = st.jti_seq.fetch_add(1, Ordering::Relaxed);
    let claims = JwtClaims {
        sub: sub.to_owned(),
        role: role.as_str().to_owned(),
        iat: now_sec,
        jti,
    };
    let payload_json = serde_json::to_vec(&claims).unwrap_or_default();
    let payload_b64 = b64url_encode(&payload_json);
    let signing_input = format!("{header_b64}.{payload_b64}");
    let sig = hmac_sha256(&st.auth_secret, signing_input.as_bytes());
    let sig_b64 = b64url_encode(&sig);
    format!("{signing_input}.{sig_b64}")
}

fn verify_jwt(token: &str) -> Option<(String, Role)> {
    let mut parts = token.split('.');
    let hdr_b64 = parts.next()?;
    let pay_b64 = parts.next()?;
    let sig_b64 = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let hdr_bytes = b64url_decode(hdr_b64)?;
    let hdr_val: Value = serde_json::from_slice(&hdr_bytes).ok()?;
    if hdr_val.get("alg").and_then(Value::as_str) != Some("HS256") {
        return None;
    }

    let sig_bytes = b64url_decode(sig_b64)?;
    if sig_bytes.len() != 32 {
        return None;
    }
    let signing_input = format!("{hdr_b64}.{pay_b64}");
    let expected = hmac_sha256(&state().auth_secret, signing_input.as_bytes());
    if expected.ct_eq(&sig_bytes).unwrap_u8() != 1 {
        return None;
    }

    let pay_bytes = b64url_decode(pay_b64)?;
    let claims: JwtClaims = serde_json::from_slice(&pay_bytes).ok()?;
    if claims.sub.trim().is_empty() {
        return None;
    }
    let role = Role::parse(&claims.role)?;
    Some((claims.sub, role))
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

fn extract_token(headers: &HeaderMap, uri: Option<&Uri>) -> Option<String> {
    if let Some(u) = uri
        && let Some(q) = u.query()
    {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=')
                && k == "token"
            {
                let decoded = percent_decode(v);
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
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

fn is_revoked(token: &str) -> bool {
    state()
        .revoked
        .read()
        .map(|g| g.contains(token))
        .unwrap_or(false)
}

fn authenticate(headers: &HeaderMap, uri: Option<&Uri>) -> Result<Principal, ApiError> {
    let st = state();
    let Some(tok) = extract_token(headers, uri) else {
        st.rejected_401.fetch_add(1, Ordering::Relaxed);
        return Err(ApiError::Unauthorized("missing token".to_owned()));
    };

    if is_revoked(&tok) {
        st.rejected_401.fetch_add(1, Ordering::Relaxed);
        return Err(ApiError::Unauthorized("token revoked".to_owned()));
    }

    let tok_bytes = tok.as_bytes();
    if tok_bytes.ct_eq(st.reader_token.as_bytes()).unwrap_u8() == 1 {
        return Ok(Principal { sub: "usr-reader".to_owned(), role: Role::Reader, token: tok });
    }
    if tok_bytes.ct_eq(st.writer_token.as_bytes()).unwrap_u8() == 1 {
        return Ok(Principal { sub: "usr-writer".to_owned(), role: Role::Writer, token: tok });
    }
    if tok_bytes.ct_eq(st.admin_token.as_bytes()).unwrap_u8() == 1 {
        return Ok(Principal { sub: "usr-admin".to_owned(), role: Role::Admin, token: tok });
    }

    if let Some((sub, role)) = verify_jwt(&tok) {
        return Ok(Principal { sub, role, token: tok });
    }

    st.rejected_401.fetch_add(1, Ordering::Relaxed);
    Err(ApiError::Unauthorized("invalid token".to_owned()))
}

#[derive(Serialize)]
pub struct PingResponse {
    pub ok: bool,
}

pub async fn public_ping() -> Json<PingResponse> {
    Json(PingResponse { ok: true })
}

#[derive(Deserialize)]
struct IssueRequest {
    sub: String,
    role: String,
}

#[derive(Serialize)]
pub struct IssueResponse {
    pub token: String,
    pub sub: String,
    pub role: String,
}

pub async fn issue(body: Bytes) -> Result<Json<IssueResponse>, ApiError> {
    let req: IssueRequest = serde_json::from_slice(&body)?;
    let sub = req.sub.trim();
    if sub.is_empty() {
        return Err(ApiError::Validation("sub is required".to_owned()));
    }
    let role = Role::parse(req.role.trim())
        .ok_or_else(|| ApiError::Validation("role must be reader|writer|admin".to_owned()))?;
    let token = sign_jwt(sub, role);
    Ok(Json(IssueResponse {
        token,
        sub: sub.to_owned(),
        role: role.as_str().to_owned(),
    }))
}

#[derive(Serialize)]
pub struct ChirpSummary {
    pub id: i64,
    pub text: &'static str,
}

#[derive(Serialize)]
pub struct ProtectedChirpsResponse {
    pub principal: String,
    pub role: &'static str,
    pub items: Vec<ChirpSummary>,
}

pub async fn protected_chirps(headers: HeaderMap) -> Result<Json<ProtectedChirpsResponse>, ApiError> {
    let p = authenticate(&headers, None)?;
    state().authorized_requests.fetch_add(1, Ordering::Relaxed);
    Ok(Json(ProtectedChirpsResponse {
        principal: p.sub,
        role: p.role.as_str(),
        items: vec![ChirpSummary { id: 1, text: "Chirp 1" }],
    }))
}

#[derive(Serialize)]
pub struct AdminResponse {
    pub principal: String,
    pub role: &'static str,
    pub ok: bool,
}

pub async fn protected_admin(headers: HeaderMap) -> Result<Json<AdminResponse>, ApiError> {
    let p = authenticate(&headers, None)?;
    if !p.role.is_admin() {
        state().rejected_403.fetch_add(1, Ordering::Relaxed);
        return Err(ApiError::Forbidden("admin role required".to_owned()));
    }
    state().authorized_requests.fetch_add(1, Ordering::Relaxed);
    Ok(Json(AdminResponse {
        principal: p.sub,
        role: "admin",
        ok: true,
    }))
}

pub async fn protected_stream(headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    let p = authenticate(&headers, Some(&uri))?;
    let st = state();
    let rev_rx = st.rev_tx.subscribe();
    let stream_rx = st.stream_tx.subscribe();
    if is_revoked(&p.token) {
        st.rejected_401.fetch_add(1, Ordering::Relaxed);
        return Err(ApiError::Unauthorized("token revoked".to_owned()));
    }
    st.authorized_requests.fetch_add(1, Ordering::Relaxed);

    let guard = StreamGuard::enter();
    let mut keepalive = tokio::time::interval(Duration::from_secs(15));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    keepalive.tick().await;

    let body_stream = stream::unfold(
        (guard, p.token, false, rev_rx, stream_rx, keepalive),
        |mut loop_st| async move {
            if !loop_st.2 {
                loop_st.2 = true;
                return Some((
                    Ok::<Bytes, Infallible>(Bytes::from_static(b": connected\n\n")),
                    loop_st,
                ));
            }
            loop {
                if is_revoked(&loop_st.1) {
                    return None;
                }
                tokio::select! {
                    biased;
                    rev = loop_st.3.recv() => {
                        match rev {
                            Ok(tok) if tok == loop_st.1 => return None,
                            Ok(_) => {}
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                if is_revoked(&loop_st.1) {
                                    return None;
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => return None,
                        }
                    }
                    ev = loop_st.4.recv() => {
                        match ev {
                            Ok(item) => return Some((Ok::<Bytes, Infallible>(item.frame), loop_st)),
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => return None,
                        }
                    }
                    _ = loop_st.5.tick() => {
                        return Some((
                            Ok::<Bytes, Infallible>(Bytes::from_static(b": keepalive\n\n")),
                            loop_st,
                        ));
                    }
                }
            }
        },
    );

    let http_res = laravel::axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body_stream))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

#[derive(Deserialize)]
struct ProtectedPublishRequest {
    text: String,
}

#[derive(Serialize)]
pub struct ProtectedPublishResponse {
    pub ok: bool,
    pub seq: i64,
}

pub async fn protected_publish(
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<ProtectedPublishResponse>, ApiError> {
    let p = authenticate(&headers, None)?;
    if !p.role.can_write() {
        state().rejected_403.fetch_add(1, Ordering::Relaxed);
        return Err(ApiError::Forbidden("writer or admin role required".to_owned()));
    }
    let req: ProtectedPublishRequest = serde_json::from_slice(&body)?;
    let st = state();
    st.authorized_requests.fetch_add(1, Ordering::Relaxed);
    let seq = st.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let payload = serde_json::json!({ "seq": seq, "text": req.text });
    let frame = Bytes::from(format!("id: {seq}\ndata: {payload}\n\n"));
    let _ = st.stream_tx.send(StreamEvent { frame });
    Ok(Json(ProtectedPublishResponse { ok: true, seq }))
}

#[derive(Deserialize)]
struct RevokeRequest {
    token: String,
}

#[derive(Serialize)]
pub struct RevokeResponse {
    pub revoked: bool,
}

pub async fn revoke(body: Bytes) -> Result<Json<RevokeResponse>, ApiError> {
    let req: RevokeRequest = serde_json::from_slice(&body)?;
    let token = req.token.trim().to_owned();
    if token.is_empty() {
        return Err(ApiError::Validation("token is required".to_owned()));
    }
    let st = state();
    st.revoked.write().expect("revoked rwlock").insert(token.clone());
    let _ = st.rev_tx.send(token);
    Ok(Json(RevokeResponse { revoked: true }))
}

#[derive(Serialize)]
pub struct StatsResponse {
    #[serde(rename = "authorizedRequests")]
    pub authorized_requests: i64,
    #[serde(rename = "rejected401")]
    pub rejected_401: i64,
    #[serde(rename = "rejected403")]
    pub rejected_403: i64,
    #[serde(rename = "activeStreams")]
    pub active_streams: i64,
    #[serde(rename = "revokedCount")]
    pub revoked_count: usize,
}

pub async fn stats() -> Json<StatsResponse> {
    let st = state();
    let revoked_count = st.revoked.read().map(|g| g.len()).unwrap_or(0);
    Json(StatsResponse {
        authorized_requests: st.authorized_requests.load(Ordering::Relaxed),
        rejected_401: st.rejected_401.load(Ordering::Relaxed),
        rejected_403: st.rejected_403.load(Ordering::Relaxed),
        active_streams: st.active_streams.load(Ordering::Relaxed),
        revoked_count,
    })
}
