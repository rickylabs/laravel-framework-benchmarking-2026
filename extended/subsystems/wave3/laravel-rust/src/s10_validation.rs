use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use bytes::Bytes;
use laravel::axum::http::StatusCode;
use laravel::http::{IntoResponse, Json, Response};
use serde::{Deserialize, Serialize};

use crate::errors::ApiError;

static VALIDATED_COUNT: AtomicI64 = AtomicI64::new(0);
static REJECTED_COUNT: AtomicI64 = AtomicI64::new(0);
static OTEL_ENABLED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoAuthor {
    pub id: i64,
    pub username: String,
    pub verified: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoMetrics {
    pub likes: i64,
    pub reposts: i64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoNested {
    pub region: String,
    pub flags: Vec<bool>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoItem {
    pub id: i64,
    pub text: String,
    pub tags: Vec<String>,
    pub metrics: EchoMetrics,
    pub nested: EchoNested,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoValidateRequest {
    pub request_id: String,
    pub author: EchoAuthor,
    pub items: Vec<EchoItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoValidateResponse {
    pub ok: bool,
    pub count: usize,
    pub checksum: i64,
    pub data: EchoValidateRequest,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S10StatsResponse {
    pub validated_count: i64,
    pub rejected_count: i64,
    pub otel_enabled: bool,
}

pub fn init() {
    let enabled = std::env::var("OTEL_ENABLED")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    OTEL_ENABLED.store(enabled, Ordering::Release);
}

fn validate_request(req: &EchoValidateRequest) -> Result<i64, String> {
    if req.request_id.trim().is_empty() {
        return Err("requestId must be non-empty".to_owned());
    }
    if req.author.id < 1 {
        return Err("author.id must be >= 1".to_owned());
    }
    if req.author.username.trim().is_empty() {
        return Err("author.username must be non-empty".to_owned());
    }
    if req.items.is_empty() || req.items.len() > 5000 {
        return Err("items length must be between 1 and 5000".to_owned());
    }

    let mut checksum: i64 = 0;
    for (idx, item) in req.items.iter().enumerate() {
        if item.text.is_empty() || item.text.chars().count() > 1000 {
            return Err(format!(
                "items[{idx}].text length must be between 1 and 1000 characters"
            ));
        }
        if item.metrics.likes < 0 || item.metrics.reposts < 0 {
            return Err(format!(
                "items[{idx}].metrics.likes and reposts must be >= 0"
            ));
        }
        if !matches!(item.nested.region.as_str(), "us" | "eu" | "apac") {
            return Err(format!(
                "items[{idx}].nested.region must be one of us, eu, apac"
            ));
        }
        checksum = checksum.wrapping_add(item.id.wrapping_add(item.metrics.likes));
    }

    Ok(checksum)
}

pub async fn echo_validate(body: Bytes) -> Result<Response, ApiError> {
    let req: EchoValidateRequest = match serde_json::from_slice(&body) {
        Ok(parsed) => parsed,
        Err(err) => {
            REJECTED_COUNT.fetch_add(1, Ordering::Relaxed);
            return Err(ApiError::Validation(format!("invalid json: {err}")));
        }
    };

    let otel_on = OTEL_ENABLED.load(Ordering::Relaxed);
    let validation_res = if otel_on {
        let span = tracing::info_span!(
            target: "wave3::s10",
            "echo.validate",
            otel.name = "echo.validate",
            request.id = %req.request_id,
            item.count = req.items.len(),
        );
        let _entered = span.enter();
        validate_request(&req)
    } else {
        validate_request(&req)
    };

    match validation_res {
        Ok(checksum) => {
            VALIDATED_COUNT.fetch_add(1, Ordering::Relaxed);
            let count = req.items.len();
            Ok((
                StatusCode::OK,
                Json(EchoValidateResponse {
                    ok: true,
                    count,
                    checksum,
                    data: req,
                }),
            )
                .into_response())
        }
        Err(msg) => {
            REJECTED_COUNT.fetch_add(1, Ordering::Relaxed);
            Err(ApiError::Validation(msg))
        }
    }
}

pub async fn stats() -> Json<S10StatsResponse> {
    Json(S10StatsResponse {
        validated_count: VALIDATED_COUNT.load(Ordering::Acquire),
        rejected_count: REJECTED_COUNT.load(Ordering::Acquire),
        otel_enabled: OTEL_ENABLED.load(Ordering::Acquire),
    })
}
