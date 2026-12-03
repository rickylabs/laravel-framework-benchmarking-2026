#![allow(clippy::missing_safety_doc)]

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::{Config, ManagerConfig, Pool, RecyclingMethod, Runtime as DeadpoolRuntime};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::VecDeque;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Runtime;
use tokio::sync::mpsc;
use tokio_postgres::NoTls;

type HmacSha256 = Hmac<Sha256>;

// ============================================================================
// 0. Boundary Crossing & S5 CPU Kernel
// ============================================================================

#[no_mangle]
pub extern "C" fn ffi_noop() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn ffi_add(a: u32, b: u32) -> u32 {
    a.wrapping_add(b)
}

#[inline(never)]
fn fnv1a_impl(iterations: u64) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    let mut i: u64 = 0;
    while i < iterations {
        h ^= i as u32;
        h = h.wrapping_mul(0x01000193);
        h ^= h >> 13;
        i += 1;
    }
    h
}

#[no_mangle]
pub extern "C" fn fnv1a_kernel(iterations: u64) -> u32 {
    fnv1a_impl(iterations)
}

/// Real crypto CPU work (iterated HMAC-SHA256 PBKDF2-like loop) for FFI vs JS comparison.
#[no_mangle]
pub unsafe extern "C" fn crypto_work_sha256(
    seed_ptr: *const u8,
    seed_len: usize,
    iterations: u32,
) -> u32 {
    if seed_ptr.is_null() {
        return 0;
    }
    let seed = std::slice::from_raw_parts(seed_ptr, seed_len);
    let mut state = [0u8; 32];
    {
        use sha2::Digest;
        let mut hasher = Sha256::new();
        hasher.update(seed);
        state.copy_from_slice(&hasher.finalize());
    }
    for i in 0..iterations {
        use sha2::Digest;
        let mut hasher = Sha256::new();
        hasher.update(state);
        hasher.update(i.to_le_bytes());
        state.copy_from_slice(&hasher.finalize());
    }
    u32::from_le_bytes([state[0], state[1], state[2], state[3]])
}

// ============================================================================
// 1. Experiment R1: Webhook HMAC-SHA256 & JWT HS256 Verify/Sign
// ============================================================================

#[inline]
fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Verifies `sha256=<64 hex>` or `<64 hex>` HMAC-SHA256 signature in constant time.
/// Returns 1 if valid, 0 if invalid, -1 on bad args.
#[no_mangle]
pub unsafe extern "C" fn hmac_sha256_verify(
    key_ptr: *const u8,
    key_len: usize,
    msg_ptr: *const u8,
    msg_len: usize,
    sig_ptr: *const u8,
    sig_len: usize,
) -> i32 {
    if key_ptr.is_null() || msg_ptr.is_null() || sig_ptr.is_null() {
        return -1;
    }
    let key = std::slice::from_raw_parts(key_ptr, key_len);
    let msg = std::slice::from_raw_parts(msg_ptr, msg_len);
    let sig_raw = std::slice::from_raw_parts(sig_ptr, sig_len);

    // Trim leading/trailing ASCII whitespace and optional `sha256=` prefix
    let mut start = 0;
    let mut end = sig_raw.len();
    while start < end && sig_raw[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && sig_raw[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    let sig_trimmed = &sig_raw[start..end];
    let hex_bytes = if sig_trimmed.len() >= 7
        && sig_trimmed[..7].eq_ignore_ascii_case(b"sha256=")
    {
        &sig_trimmed[7..]
    } else {
        sig_trimmed
    };

    if hex_bytes.len() != 64 {
        return 0;
    }
    let mut sig_bytes = [0u8; 32];
    for i in 0..32 {
        let hi = match decode_hex_nibble(hex_bytes[i * 2]) {
            Some(v) => v,
            None => return 0,
        };
        let lo = match decode_hex_nibble(hex_bytes[i * 2 + 1]) {
            Some(v) => v,
            None => return 0,
        };
        sig_bytes[i] = (hi << 4) | lo;
    }

    let mut mac = match HmacSha256::new_from_slice(key) {
        Ok(m) => m,
        Err(_) => return -1,
    };
    mac.update(msg);
    let expected = mac.finalize().into_bytes();
    if expected.as_slice().ct_eq(&sig_bytes).into() {
        1
    } else {
        0
    }
}

#[derive(Deserialize)]
struct JwtHeader<'a> {
    alg: Option<&'a str>,
}

#[derive(Deserialize)]
struct JwtClaims<'a> {
    sub: Option<&'a str>,
    role: Option<&'a str>,
    exp: Option<i64>,
}

/// Verifies HS256 JWT in one FFI call, checking signature, alg=HS256, non-empty sub,
/// role in {reader, writer, admin}, and exp >= now_sec.
/// Writes `sub` UTF-8 bytes into `out_sub_ptr` (up to `out_sub_cap`) and writes
/// role code: 1=reader, 2=writer, 3=admin into `*out_role_code`.
/// Returns `sub.len() as i32` on success, `0` on invalid/expired, `-1` on buffer too small.
#[no_mangle]
pub unsafe extern "C" fn jwt_hs256_verify(
    key_ptr: *const u8,
    key_len: usize,
    tok_ptr: *const u8,
    tok_len: usize,
    now_sec: i64,
    out_role_code: *mut i32,
    out_sub_ptr: *mut u8,
    out_sub_cap: usize,
) -> i32 {
    if key_ptr.is_null() || tok_ptr.is_null() || out_role_code.is_null() || out_sub_ptr.is_null() {
        return 0;
    }
    let key = std::slice::from_raw_parts(key_ptr, key_len);
    let tok = std::slice::from_raw_parts(tok_ptr, tok_len);

    // Split into 3 segments by '.'
    let dot1 = match tok.iter().position(|&b| b == b'.') {
        Some(i) if i > 0 => i,
        _ => return 0,
    };
    let rest = &tok[dot1 + 1..];
    let dot2_rel = match rest.iter().position(|&b| b == b'.') {
        Some(i) if i > 0 => i,
        _ => return 0,
    };
    let dot2 = dot1 + 1 + dot2_rel;
    if dot2 + 1 >= tok.len() || tok[dot2 + 1..].contains(&b'.') {
        return 0;
    }

    let signing_input = &tok[..dot2];
    let header_b64 = &tok[..dot1];
    let payload_b64 = &tok[dot1 + 1..dot2];
    let sig_b64 = &tok[dot2 + 1..];

    let mut sig_buf = [0u8; 64];
    let sig_len = match URL_SAFE_NO_PAD.decode_slice(sig_b64, &mut sig_buf) {
        Ok(n) if n == 32 => n,
        _ => return 0,
    };

    let mut mac = match HmacSha256::new_from_slice(key) {
        Ok(m) => m,
        Err(_) => return 0,
    };
    mac.update(signing_input);
    let expected = mac.finalize().into_bytes();
    if !bool::from(expected.as_slice().ct_eq(&sig_buf[..sig_len])) {
        return 0;
    }

    // Decode header and payload on stack for small JWTs, Vec fallback for large
    let mut hdr_stack = [0u8; 256];
    let hdr_len = match URL_SAFE_NO_PAD.decode_slice(header_b64, &mut hdr_stack) {
        Ok(n) => n,
        Err(_) => return 0,
    };
    let hdr: JwtHeader = match serde_json::from_slice(&hdr_stack[..hdr_len]) {
        Ok(h) => h,
        Err(_) => return 0,
    };
    if hdr.alg != Some("HS256") {
        return 0;
    }

    let mut pay_stack = [0u8; 1024];
    let pay_vec;
    let pay_bytes: &[u8] = if payload_b64.len() <= 1024 {
        match URL_SAFE_NO_PAD.decode_slice(payload_b64, &mut pay_stack) {
            Ok(n) => &pay_stack[..n],
            Err(_) => return 0,
        }
    } else {
        pay_vec = match URL_SAFE_NO_PAD.decode(payload_b64) {
            Ok(v) => v,
            Err(_) => return 0,
        };
        &pay_vec
    };

    let claims: JwtClaims = match serde_json::from_slice(pay_bytes) {
        Ok(c) => c,
        Err(_) => return 0,
    };
    if let Some(exp) = claims.exp {
        if exp < now_sec {
            return 0;
        }
    }
    let sub = match claims.sub {
        Some(s) if !s.is_empty() => s,
        _ => return 0,
    };
    let role_code = match claims.role {
        Some("reader") => 1,
        Some("writer") => 2,
        Some("admin") => 3,
        _ => return 0,
    };

    if sub.len() > out_sub_cap {
        return -1;
    }
    *out_role_code = role_code;
    std::ptr::copy_nonoverlapping(sub.as_ptr(), out_sub_ptr, sub.len());
    sub.len() as i32
}

// ============================================================================
// 2. Experiment R2: S10 Schema Validation & Serialization (`serde_json`)
// ============================================================================

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EchoAuthor {
    id: i64,
    username: String,
    verified: bool,
}

#[derive(Deserialize, Serialize)]
struct EchoMetrics {
    likes: i64,
    reposts: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum EchoRegion {
    Us,
    Eu,
    Apac,
}

#[derive(Deserialize, Serialize)]
struct EchoNested {
    region: EchoRegion,
    flags: Vec<bool>,
}

#[derive(Deserialize, Serialize)]
struct EchoItem {
    id: i64,
    text: String,
    tags: Vec<String>,
    metrics: EchoMetrics,
    nested: EchoNested,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EchoValidateInput {
    request_id: String,
    author: EchoAuthor,
    items: Vec<EchoItem>,
}

#[derive(Serialize)]
struct EchoValidateOutput<'a> {
    ok: bool,
    count: usize,
    checksum: i64,
    data: &'a EchoValidateInput,
}

/// Parses, strictly validates (matching `EchoValidateInputSchema`), computes checksum,
/// and serializes `EchoValidateOutput` JSON into `out_ptr` (`out_cap`).
/// Returns:
///   >= 0 : output byte length
///   -1   : invalid JSON
///   -2   : schema validation error
///   < -1000 : buffer too small, needed length = (-ret - 1000)
#[no_mangle]
pub unsafe extern "C" fn validate_echo_json(
    in_ptr: *const u8,
    in_len: usize,
    out_ptr: *mut u8,
    out_cap: usize,
) -> i64 {
    if in_ptr.is_null() || out_ptr.is_null() {
        return -1;
    }
    let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let input_bytes = std::slice::from_raw_parts(in_ptr, in_len);
        let parsed: EchoValidateInput = match serde_json::from_slice(input_bytes) {
            Ok(v) => v,
            Err(_) => return -2i64,
        };

        if parsed.request_id.is_empty()
            || parsed.author.id < 1
            || parsed.author.username.is_empty()
            || parsed.items.is_empty()
            || parsed.items.len() > 5000
        {
            return -2;
        }

        let mut checksum: i64 = 0;
        for item in &parsed.items {
            if item.id < 1
                || item.text.is_empty()
                || item.text.encode_utf16().count() > 1000
                || item.metrics.likes < 0
                || item.metrics.reposts < 0
            {
                return -2;
            }
            checksum += item.id + item.metrics.likes;
        }

        let out_obj = EchoValidateOutput {
            ok: true,
            count: parsed.items.len(),
            checksum,
            data: &parsed,
        };
        let encoded = match serde_json::to_vec(&out_obj) {
            Ok(v) => v,
            Err(_) => return -1,
        };
        if encoded.len() > out_cap {
            return -((encoded.len() as i64) + 1000);
        }
        std::ptr::copy_nonoverlapping(encoded.as_ptr(), out_ptr, encoded.len());
        encoded.len() as i64
    }));
    res.unwrap_or(-1)
}

// ============================================================================
// 3. Experiment R3-A: Native Tokio SSE Broadcast Hub (S7)
// ============================================================================

struct BufferedFrame {
    seq: u64,
    bytes: Bytes,
}

struct SseSubscriber {
    id: u64,
    token: String,
    tx: mpsc::Sender<Bytes>,
}

struct SseHubState {
    max_buffer: usize,
    upstream_port: AtomicUsize,
    last_seq: AtomicU64,
    published_total: AtomicU64,
    subscriber_count: AtomicUsize,
    next_sub_id: AtomicU64,
    shutdown: AtomicBool,
    revoked_tokens: DashMap<String, ()>,
    subscribers_by_token: DashMap<String, Vec<Arc<SseSubscriber>>>,
    all_subscribers: RwLock<Vec<Arc<SseSubscriber>>>,
    ring: RwLock<VecDeque<BufferedFrame>>,
}

impl SseHubState {
    fn new(max_buffer: usize, upstream_port: u16) -> Self {
        Self {
            max_buffer,
            upstream_port: AtomicUsize::new(upstream_port as usize),
            last_seq: AtomicU64::new(0),
            published_total: AtomicU64::new(0),
            subscriber_count: AtomicUsize::new(0),
            next_sub_id: AtomicU64::new(1),
            shutdown: AtomicBool::new(false),
            revoked_tokens: DashMap::new(),
            subscribers_by_token: DashMap::new(),
            all_subscribers: RwLock::new(Vec::with_capacity(4096)),
            ring: RwLock::new(VecDeque::with_capacity(max_buffer.min(16384))),
        }
    }

    fn publish_raw(&self, payload_json: &str) -> u64 {
        let seq = self.last_seq.fetch_add(1, Ordering::Relaxed) + 1;
        self.published_total.fetch_add(1, Ordering::Relaxed);
        let frame_str = format!("id: {seq}\ndata: {{\"seq\":{seq},\"payload\":{payload_json}}}\n\n");
        let chunk_str = format!("{:x}\r\n{frame_str}\r\n", frame_str.len());
        let bytes = Bytes::from(chunk_str);

        {
            let mut ring = self.ring.write().unwrap();
            if ring.len() >= self.max_buffer {
                ring.pop_front();
            }
            ring.push_back(BufferedFrame {
                seq,
                bytes: bytes.clone(),
            });
        }

        let subs = self.all_subscribers.read().unwrap();
        for sub in subs.iter() {
            let _ = sub.tx.try_send(bytes.clone());
        }
        seq
    }

    fn replay_since(&self, after_seq: u64) -> Vec<Bytes> {
        let ring = self.ring.read().unwrap();
        let mut out = Vec::new();
        for f in ring.iter() {
            if f.seq > after_seq {
                out.push(f.bytes.clone());
            }
        }
        out
    }

    fn revoke(&self, token: &str) {
        self.revoked_tokens.insert(token.to_string(), ());
        if let Some((_, list)) = self.subscribers_by_token.remove(token) {
            let count = list.len();
            if count > 0 {
                let mut all = self.all_subscribers.write().unwrap();
                let remove_ids: Vec<u64> = list.iter().map(|s| s.id).collect();
                all.retain(|s| !remove_ids.contains(&s.id));
                self.subscriber_count.fetch_sub(count, Ordering::Relaxed);
            }
            // Dropping `list` drops `tx`, closing every subscriber's stream immediately!
        }
    }

    fn unregister(&self, sub_id: u64, token: &str) {
        let mut removed = false;
        if let Some(mut entry) = self.subscribers_by_token.get_mut(token) {
            let before = entry.len();
            entry.retain(|s| s.id != sub_id);
            if entry.len() < before {
                removed = true;
            }
            if entry.is_empty() {
                drop(entry);
                self.subscribers_by_token.remove_if(token, |_, v| v.is_empty());
            }
        }
        if removed {
            let mut all = self.all_subscribers.write().unwrap();
            all.retain(|s| s.id != sub_id);
            self.subscriber_count.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

struct SseHubHandle {
    rt: Runtime,
    state: Arc<SseHubState>,
    port: u16,
}

static HUB_LOCK: OnceLock<RwLock<Option<SseHubHandle>>> = OnceLock::new();

fn hub_cell() -> &'static RwLock<Option<SseHubHandle>> {
    HUB_LOCK.get_or_init(|| RwLock::new(None))
}

fn extract_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for part in query.split('&') {
        if let Some((k, v)) = part.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

async fn handle_sse_conn(mut stream: TcpStream, state: Arc<SseHubState>) {
    let _ = stream.set_nodelay(true);
    let mut buf = [0u8; 4096];
    let mut read_len = 0;
    loop {
        match stream.read(&mut buf[read_len..]).await {
            Ok(0) => return,
            Ok(n) => {
                read_len += n;
                if buf[..read_len].windows(4).any(|w| w == b"\r\n\r\n") || read_len == buf.len() {
                    break;
                }
            }
            Err(_) => return,
        }
    }

    let req_text = String::from_utf8_lossy(&buf[..read_len]);
    let mut lines = req_text.split("\r\n");
    let first_line = lines.next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    let mut auth_token: Option<String> = extract_query_param(query, "token").map(|s| s.to_string());
    let mut last_event_id: Option<u64> = extract_query_param(query, "after").and_then(|s| s.parse().ok());

    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let vt = v.trim();
            if kl == "authorization" && auth_token.is_none() {
                if let Some(rest) = vt.strip_prefix("Bearer ").or_else(|| vt.strip_prefix("bearer ")) {
                    auth_token = Some(rest.trim().to_string());
                }
            } else if kl == "last-event-id" && last_event_id.is_none() {
                last_event_id = vt.parse().ok();
            }
        }
    }

    // Handle /up, /stats, /publish, /revoke on same port for standalone S7 benchmark parity,
    // OR let TS call FFI directly! Let's handle /up + /stats + /stream + /publish + /revoke cleanly.
    let upstream_port = state.upstream_port.load(Ordering::Relaxed);
    if upstream_port == 0 && method == "GET" && path == "/up" {
        let body = b"{\"ok\":true,\"mode\":\"rust-ffi-hub\"}";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        let _ = stream.write_all(body).await;
        return;
    }

    if upstream_port == 0 && method == "GET" && path == "/stats" {
        let subs = state.subscriber_count.load(Ordering::Relaxed);
        let pub_total = state.published_total.load(Ordering::Relaxed);
        let last_seq = state.last_seq.load(Ordering::Relaxed);
        let revoked = state.revoked_tokens.len();
        let body = format!(
            "{{\"subscribers\":{subs},\"published\":{pub_total},\"lastSeq\":{last_seq},\"revokedCount\":{revoked}}}"
        );
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        return;
    }

    if path != "/stream" || method != "GET" {
        let upstream_port = state.upstream_port.load(Ordering::Relaxed);
        if upstream_port > 0 {
            if let Ok(mut up) = TcpStream::connect(("127.0.0.1", upstream_port as u16)).await {
                let _ = up.set_nodelay(true);
                if up.write_all(&buf[..read_len]).await.is_ok() {
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut up).await;
                    return;
                }
            }
        }
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }

    let token = match auth_token {
        Some(t) if !t.is_empty() && !state.revoked_tokens.contains_key(&t) => t,
        _ => {
            let body = b"{\"code\":\"UNAUTHORIZED\"}";
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.write_all(body).await;
            return;
        }
    };

    let headers = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\nX-Accel-Buffering: no\r\n\r\nd\r\n: connected\n\n\r\n";
    if stream.write_all(headers).await.is_err() {
        return;
    }

    if let Some(after_seq) = last_event_id {
        for frame in state.replay_since(after_seq) {
            if stream.write_all(&frame).await.is_err() {
                return;
            }
        }
    }

    let (tx, mut rx) = mpsc::channel::<Bytes>(64);
    let sub_id = state.next_sub_id.fetch_add(1, Ordering::Relaxed);
    let sub = Arc::new(SseSubscriber {
        id: sub_id,
        token: token.clone(),
        tx,
    });

    if state.revoked_tokens.contains_key(&token) {
        return;
    }

    state
        .subscribers_by_token
        .entry(token.clone())
        .or_default()
        .push(sub.clone());
    {
        let mut all = state.all_subscribers.write().unwrap();
        all.push(sub);
    }
    state.subscriber_count.fetch_add(1, Ordering::Relaxed);

    let mut read_probe = [0u8; 64];
    loop {
        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Some(bytes) => {
                        if stream.write_all(&bytes).await.is_err() {
                            break;
                        }
                    }
                    None => {
                        // Channel closed by revoke -> send chunked terminator and close TCP socket
                        let _ = stream.write_all(b"0\r\n\r\n").await;
                        break;
                    }
                }
            }
            r = stream.read(&mut read_probe) => {
                match r {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        }
    }

    state.unregister(sub_id, &token);
}

#[no_mangle]
pub extern "C" fn sse_hub_start(
    port: u16,
    upstream_port: u16,
    max_buffer: usize,
    worker_threads: usize,
) -> i32 {
    let mut guard = hub_cell().write().unwrap();
    if guard.is_some() {
        return guard.as_ref().unwrap().port as i32;
    }
    let threads = worker_threads.max(1).min(8);
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(threads)
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(_) => return -1,
    };
    let state = Arc::new(SseHubState::new(max_buffer.max(64), upstream_port));
    let bound_port = rt.block_on(async {
        let listener = TcpListener::bind(("0.0.0.0", port)).await.ok()?;
        let local_port = listener.local_addr().ok()?.port();
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                if st.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                match listener.accept().await {
                    Ok((stream, _addr)) => {
                        let c_st = st.clone();
                        tokio::spawn(async move {
                            handle_sse_conn(stream, c_st).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        });
        Some(local_port)
    });
    match bound_port {
        Some(p) => {
            *guard = Some(SseHubHandle { rt, state, port: p });
            p as i32
        }
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn sse_hub_publish(
    count: u32,
    payload_ptr: *const u8,
    payload_len: usize,
    out_first_seq: *mut u64,
    out_last_seq: *mut u64,
) -> i32 {
    let payload = if payload_ptr.is_null() || payload_len == 0 {
        "{}"
    } else {
        std::str::from_utf8(std::slice::from_raw_parts(payload_ptr, payload_len)).unwrap_or("{}")
    };
    let guard = hub_cell().read().unwrap();
    let Some(handle) = guard.as_ref() else {
        return -1;
    };
    let first = handle.state.last_seq.load(Ordering::Relaxed) + 1;
    let mut last = first - 1;
    for i in 0..count {
        if payload == "{}" && count > 1 {
            let p = format!("{{\"idx\":{i}}}");
            last = handle.state.publish_raw(&p);
        } else {
            last = handle.state.publish_raw(payload);
        }
    }
    if !out_first_seq.is_null() {
        *out_first_seq = first;
    }
    if !out_last_seq.is_null() {
        *out_last_seq = last;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn sse_hub_revoke(tok_ptr: *const u8, tok_len: usize) -> i32 {
    if tok_ptr.is_null() {
        return -1;
    }
    let tok = match std::str::from_utf8(std::slice::from_raw_parts(tok_ptr, tok_len)) {
        Ok(s) => s.trim(),
        Err(_) => return -1,
    };
    let guard = hub_cell().read().unwrap();
    let Some(handle) = guard.as_ref() else {
        return -1;
    };
    handle.state.revoke(tok);
    0
}

#[no_mangle]
pub unsafe extern "C" fn sse_hub_stats(
    out_subs: *mut u64,
    out_published: *mut u64,
    out_last_seq: *mut u64,
    out_revoked: *mut u64,
) -> i32 {
    let guard = hub_cell().read().unwrap();
    let Some(handle) = guard.as_ref() else {
        return -1;
    };
    if !out_subs.is_null() {
        *out_subs = handle.state.subscriber_count.load(Ordering::Relaxed) as u64;
    }
    if !out_published.is_null() {
        *out_published = handle.state.published_total.load(Ordering::Relaxed);
    }
    if !out_last_seq.is_null() {
        *out_last_seq = handle.state.last_seq.load(Ordering::Relaxed);
    }
    if !out_revoked.is_null() {
        *out_revoked = handle.state.revoked_tokens.len() as u64;
    }
    0
}

#[no_mangle]
pub extern "C" fn sse_hub_stop() -> i32 {
    let mut guard = hub_cell().write().unwrap();
    if let Some(handle) = guard.take() {
        handle.state.shutdown.store(true, Ordering::Relaxed);
        handle.rt.shutdown_background();
    }
    0
}

// ============================================================================
// 4. Experiment R3-B: Native Tokio-Postgres Pool Bridge (S9)
// ============================================================================

struct PgBridge {
    rt: Runtime,
    pool: Pool,
    bulk_seq: AtomicI64,
}

static PG_BRIDGE: OnceLock<RwLock<Option<PgBridge>>> = OnceLock::new();

fn pg_cell() -> &'static RwLock<Option<PgBridge>> {
    PG_BRIDGE.get_or_init(|| RwLock::new(None))
}

#[derive(Serialize)]
struct PgAuthor {
    id: i32,
    username: String,
}

#[derive(Serialize)]
struct PgChirp {
    id: i32,
    text: String,
    author_id: i32,
    attributes: Box<serde_json::value::RawValue>,
    counter: i32,
    created_at: String,
    author: PgAuthor,
}

#[derive(Serialize)]
struct PgPage {
    items: Vec<PgChirp>,
    count: i64,
    page: i32,
}

#[derive(Serialize)]
struct PgJsonbRes {
    items: Vec<PgChirp>,
    count: usize,
}

#[derive(Serialize)]
struct PgLockRes {
    id: i32,
    counter: i32,
}

fn row_to_chirp(row: &tokio_postgres::Row) -> PgChirp {
    let id: i32 = row.get(0);
    let text: String = row.get(1);
    let author_id: i32 = row.get(2);
    let attrs_str: &str = row.get(3);
    let attributes = serde_json::value::RawValue::from_string(attrs_str.to_string())
        .unwrap_or_else(|_| serde_json::value::RawValue::from_string("{}".to_string()).unwrap());
    let counter: i32 = row.get(4);
    let created_at: String = row.get(5);
    let author_ref_id: i32 = row.get(6);
    let author_username: String = row.get(7);
    PgChirp {
        id,
        text,
        author_id,
        attributes,
        counter,
        created_at,
        author: PgAuthor {
            id: author_ref_id,
            username: author_username,
        },
    }
}

#[no_mangle]
pub unsafe extern "C" fn pg_pool_init(
    url_ptr: *const u8,
    url_len: usize,
    max_conns: usize,
) -> i32 {
    if url_ptr.is_null() {
        return -1;
    }
    let url = match std::str::from_utf8(std::slice::from_raw_parts(url_ptr, url_len)) {
        Ok(s) => s.to_string(),
        Err(_) => return -1,
    };
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(_) => return -1,
    };

    let mut cfg = Config::new();
    cfg.url = Some(url);
    cfg.manager = Some(ManagerConfig {
        recycling_method: RecyclingMethod::Fast,
    });
    cfg.pool = Some(deadpool_postgres::PoolConfig::new(max_conns.max(2)));

    let pool = rt.block_on(async {
        let p = cfg.create_pool(Some(DeadpoolRuntime::Tokio1), NoTls).ok()?;
        let client = p.get().await.ok()?;
        client.simple_query("SELECT 1").await.ok()?;
        Some(p)
    });
    match pool {
        Some(p) => {
            *pg_cell().write().unwrap() = Some(PgBridge {
                rt,
                pool: p,
                bulk_seq: AtomicI64::new(0),
            });
            0
        }
        None => -2,
    }
}

unsafe fn write_json_out<T: Serialize>(val: &T, out_ptr: *mut u8, out_cap: usize) -> i64 {
    match serde_json::to_vec(val) {
        Ok(v) => {
            if v.len() > out_cap {
                -((v.len() as i64) + 1000)
            } else {
                std::ptr::copy_nonoverlapping(v.as_ptr(), out_ptr, v.len());
                v.len() as i64
            }
        }
        Err(_) => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn pg_get_pk(id: i32, out_ptr: *mut u8, out_cap: usize) -> i64 {
    if out_ptr.is_null() {
        return -1;
    }
    let guard = pg_cell().read().unwrap();
    let Some(b) = guard.as_ref() else {
        return -1;
    };
    b.rt.block_on(async {
        let client = match b.pool.get().await {
            Ok(c) => c,
            Err(_) => return -1,
        };
        let row = match client
            .query_opt(
                r#"SELECT c.id, c.text, c.author_id, c.attributes::text, c.counter,
                          to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                          a.id, a.username
                   FROM "chirps" c
                   INNER JOIN "authors" a ON a.id = c.author_id
                   WHERE c.id = $1"#,
                &[&id],
            )
            .await
        {
            Ok(Some(r)) => r,
            Ok(None) => return 0, // not found
            Err(_) => return -1,
        };
        let dto = row_to_chirp(&row);
        write_json_out(&dto, out_ptr, out_cap)
    })
}

#[no_mangle]
pub unsafe extern "C" fn pg_get_page(
    page: i32,
    per_page: i32,
    out_ptr: *mut u8,
    out_cap: usize,
) -> i64 {
    if out_ptr.is_null() {
        return -1;
    }
    let guard = pg_cell().read().unwrap();
    let Some(b) = guard.as_ref() else {
        return -1;
    };
    let offset = ((page - 1) * per_page) as i64;
    let limit = per_page as i64;
    b.rt.block_on(async {
        let c1 = match b.pool.get().await {
            Ok(c) => c,
            Err(_) => return -1,
        };
        let c2 = match b.pool.get().await {
            Ok(c) => c,
            Err(_) => return -1,
        };
        let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&limit, &offset];
        let (cnt_res, rows_res) = tokio::join!(
            c1.query_one(r#"SELECT COUNT(*) FROM "chirps""#, &[]),
            c2.query(
                r#"SELECT c.id, c.text, c.author_id, c.attributes::text, c.counter,
                          to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                          a.id, a.username
                   FROM "chirps" c
                   INNER JOIN "authors" a ON a.id = c.author_id
                   ORDER BY c.id DESC
                   LIMIT $1 OFFSET $2"#,
                &params,
            )
        );
        let count: i64 = match cnt_res {
            Ok(r) => r.get(0),
            Err(_) => return -1,
        };
        let rows = match rows_res {
            Ok(r) => r,
            Err(_) => return -1,
        };
        let items: Vec<PgChirp> = rows.iter().map(row_to_chirp).collect();
        write_json_out(&PgPage { items, count, page }, out_ptr, out_cap)
    })
}

#[no_mangle]
pub unsafe extern "C" fn pg_find_jsonb(
    cat_ptr: *const u8,
    cat_len: usize,
    min_priority: i32,
    limit: i32,
    out_ptr: *mut u8,
    out_cap: usize,
) -> i64 {
    if cat_ptr.is_null() || out_ptr.is_null() {
        return -1;
    }
    let cat = match std::str::from_utf8(std::slice::from_raw_parts(cat_ptr, cat_len)) {
        Ok(s) => s,
        Err(_) => return -1,
    };
    let guard = pg_cell().read().unwrap();
    let Some(b) = guard.as_ref() else {
        return -1;
    };
    let limit_i64 = limit as i64;
    b.rt.block_on(async {
        let client = match b.pool.get().await {
            Ok(c) => c,
            Err(_) => return -1,
        };
        let rows = match client
            .query(
                r#"SELECT c.id, c.text, c.author_id, c.attributes::text, c.counter,
                          to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                          a.id, a.username
                   FROM "chirps" c
                   INNER JOIN "authors" a ON a.id = c.author_id
                   WHERE c.attributes @> jsonb_build_object('category', $1::text)
                     AND COALESCE((c.attributes->>'priority')::int, 0) >= $2
                   ORDER BY c.id DESC
                   LIMIT $3"#,
                &[&cat, &min_priority, &limit_i64],
            )
            .await
        {
            Ok(r) => r,
            Err(_) => return -1,
        };
        let items: Vec<PgChirp> = rows.iter().map(row_to_chirp).collect();
        let count = items.len();
        write_json_out(&PgJsonbRes { items, count }, out_ptr, out_cap)
    })
}

#[no_mangle]
pub extern "C" fn pg_bulk_insert(count: i32) -> i32 {
    let guard = pg_cell().read().unwrap();
    let Some(b) = guard.as_ref() else {
        return -1;
    };
    let n = count.max(1) as usize;
    let mut texts = Vec::with_capacity(n);
    let mut author_ids = Vec::with_capacity(n);
    let mut attrs = Vec::with_capacity(n);
    let cats = ["tech", "news", "ops", "rust"];
    for i in 0..n {
        let seq = b.bulk_seq.fetch_add(1, Ordering::Relaxed) + 1;
        texts.push(format!("Bulk chirp {seq}"));
        author_ids.push(((i % 10) + 1) as i32);
        let cat = cats[(seq as usize) % 4];
        let prio = ((seq % 5) + 1) as i64;
        attrs.push(format!("{{\"category\":\"{cat}\",\"priority\":{prio},\"source\":\"bulk\"}}"));
    }

    b.rt.block_on(async {
        let mut client = match b.pool.get().await {
            Ok(c) => c,
            Err(_) => return -1,
        };
        let tx = match client.transaction().await {
            Ok(t) => t,
            Err(_) => return -1,
        };
        if tx
            .execute(
                r#"INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
                   SELECT t, a, attr::jsonb, 0
                   FROM unnest($1::text[], $2::int[], $3::text[]) AS v(t, a, attr)"#,
                &[&texts, &author_ids, &attrs],
            )
            .await
            .is_err()
        {
            let _ = tx.rollback().await;
            return -1;
        }
        if tx.commit().await.is_err() {
            return -1;
        }
        count
    })
}

#[no_mangle]
pub unsafe extern "C" fn pg_lock_increment(id: i32, out_ptr: *mut u8, out_cap: usize) -> i64 {
    if out_ptr.is_null() {
        return -1;
    }
    let guard = pg_cell().read().unwrap();
    let Some(b) = guard.as_ref() else {
        return -1;
    };
    b.rt.block_on(async {
        let mut client = match b.pool.get().await {
            Ok(c) => c,
            Err(_) => return -1,
        };
        let tx = match client.transaction().await {
            Ok(t) => t,
            Err(_) => return -1,
        };
        let row = match tx
            .query_opt(
                r#"SELECT "id", "counter" FROM "chirps" WHERE "id" = $1 FOR UPDATE"#,
                &[&id],
            )
            .await
        {
            Ok(Some(r)) => r,
            Ok(None) => {
                let _ = tx.rollback().await;
                return 0;
            }
            Err(_) => {
                let _ = tx.rollback().await;
                return -1;
            }
        };
        let cur: i32 = row.get(1);
        let next_counter = cur + 1;
        if tx
            .execute(
                r#"UPDATE "chirps" SET "counter" = $1 WHERE "id" = $2"#,
                &[&next_counter, &id],
            )
            .await
            .is_err()
        {
            let _ = tx.rollback().await;
            return -1;
        }
        if tx.commit().await.is_err() {
            return -1;
        }
        write_json_out(
            &PgLockRes {
                id,
                counter: next_counter,
            },
            out_ptr,
            out_cap,
        )
    })
}

#[no_mangle]
pub extern "C" fn pg_pool_close() -> i32 {
    let mut guard = pg_cell().write().unwrap();
    if let Some(b) = guard.take() {
        b.rt.shutdown_background();
    }
    0
}
