#![allow(clippy::missing_safety_doc)]

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

const BUF_CAP: usize = 1024 * 1024; // 1 MiB static scratch buffers for zero-alloc boundary
static mut IN_BUF: [u8; BUF_CAP] = [0u8; BUF_CAP];
static mut OUT_BUF: [u8; BUF_CAP] = [0u8; BUF_CAP];
static mut KEY_BUF: [u8; 4096] = [0u8; 4096];
static mut SIG_BUF: [u8; 4096] = [0u8; 4096];

#[no_mangle]
pub extern "C" fn wasm_noop() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn wasm_in_ptr() -> *mut u8 {
    core::ptr::addr_of_mut!(IN_BUF).cast()
}

#[no_mangle]
pub extern "C" fn wasm_out_ptr() -> *mut u8 {
    core::ptr::addr_of_mut!(OUT_BUF).cast()
}

#[no_mangle]
pub extern "C" fn wasm_key_ptr() -> *mut u8 {
    core::ptr::addr_of_mut!(KEY_BUF).cast()
}

#[no_mangle]
pub extern "C" fn wasm_sig_ptr() -> *mut u8 {
    core::ptr::addr_of_mut!(SIG_BUF).cast()
}

#[no_mangle]
pub extern "C" fn wasm_buf_cap() -> usize {
    BUF_CAP
}

#[no_mangle]
pub extern "C" fn fnv1a_kernel(iterations: u64) -> u32 {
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

#[inline]
fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[no_mangle]
pub unsafe extern "C" fn hmac_sha256_verify(key_len: usize, msg_len: usize, sig_len: usize) -> i32 {
    if key_len > 4096 || msg_len > BUF_CAP || sig_len > 4096 {
        return -1;
    }
    let key = core::slice::from_raw_parts(core::ptr::addr_of!(KEY_BUF).cast::<u8>(), key_len);
    let msg = core::slice::from_raw_parts(core::ptr::addr_of!(IN_BUF).cast::<u8>(), msg_len);
    let sig_raw = core::slice::from_raw_parts(core::ptr::addr_of!(SIG_BUF).cast::<u8>(), sig_len);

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

/// Returns: (role_code << 16) | sub_len on success, 0 on failure
#[no_mangle]
pub unsafe extern "C" fn jwt_hs256_verify(key_len: usize, tok_len: usize, now_sec: i64) -> i32 {
    if key_len > 4096 || tok_len > BUF_CAP {
        return 0;
    }
    let key = core::slice::from_raw_parts(core::ptr::addr_of!(KEY_BUF).cast::<u8>(), key_len);
    let tok = core::slice::from_raw_parts(core::ptr::addr_of!(IN_BUF).cast::<u8>(), tok_len);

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

    let mut pay_stack = [0u8; 2048];
    let pay_len = match URL_SAFE_NO_PAD.decode_slice(payload_b64, &mut pay_stack) {
        Ok(n) => n,
        Err(_) => return 0,
    };
    let claims: JwtClaims = match serde_json::from_slice(&pay_stack[..pay_len]) {
        Ok(c) => c,
        Err(_) => return 0,
    };
    if let Some(exp) = claims.exp {
        if exp < now_sec {
            return 0;
        }
    }
    let sub = match claims.sub {
        Some(s) if !s.is_empty() && s.len() <= BUF_CAP => s,
        _ => return 0,
    };
    let role_code = match claims.role {
        Some("reader") => 1i32,
        Some("writer") => 2i32,
        Some("admin") => 3i32,
        _ => return 0,
    };
    let out = core::slice::from_raw_parts_mut(core::ptr::addr_of_mut!(OUT_BUF).cast::<u8>(), sub.len());
    out.copy_from_slice(sub.as_bytes());
    (role_code << 16) | (sub.len() as i32)
}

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

#[no_mangle]
pub unsafe extern "C" fn validate_echo_json(in_len: usize) -> i32 {
    if in_len > BUF_CAP {
        return -1;
    }
    let input_bytes = core::slice::from_raw_parts(core::ptr::addr_of!(IN_BUF).cast::<u8>(), in_len);
    let parsed: EchoValidateInput = match serde_json::from_slice(input_bytes) {
        Ok(v) => v,
        Err(_) => return -2,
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
    if encoded.len() > BUF_CAP {
        return -3;
    }
    let out = core::slice::from_raw_parts_mut(core::ptr::addr_of_mut!(OUT_BUF).cast::<u8>(), encoded.len());
    out.copy_from_slice(&encoded);
    encoded.len() as i32
}
