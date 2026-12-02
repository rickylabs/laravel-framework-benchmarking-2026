use std::sync::OnceLock;

use bytes::Bytes;
use laravel::axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use laravel::http::{IntoResponse, Json, Response};
use laravel::http::client::Client;
use laravel::time::ToSpan;

use crate::config::enterprise::EnterpriseConfig;
use crate::errors::ApiError;
use crate::http::handlers::chirps::parse_page_query;
use crate::models::{ChirpListResponse, FeedResponse};

static S2S_CLIENT: OnceLock<Client> = OnceLock::new();

fn s2s_client() -> &'static Client {
    S2S_CLIENT.get_or_init(|| Client::new().timeout(15.seconds()))
}

fn with_served_by_bff(mut res: Response) -> Response {
    res.headers_mut().insert(
        HeaderName::from_static("x-served-by"),
        HeaderValue::from_static("feed-bff"),
    );
    res
}

pub async fn feed(uri: Uri) -> Result<Response, ApiError> {
    let page = parse_page_query(&uri);
    let base_url = &EnterpriseConfig::global().chirps_service_url;

    let upstream = s2s_client()
        .base_url(base_url)
        .get("/api/v1/chirps")
        .query([("page", page.to_string())])
        .accept_json()
        .send()
        .await
        .map_err(ApiError::internal)?;

    if !upstream.successful() {
        let status = StatusCode::from_u16(upstream.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY);
        return Err(ApiError::Upstream {
            status,
            body: upstream.bytes().clone(),
            retry_after: upstream.header("retry-after").map(str::to_owned),
            served_by_bff: true,
        });
    }

    let list: ChirpListResponse = upstream.json().map_err(ApiError::internal)?;
    let next = if list.next.is_some() {
        Some(format!("/api/v1/feed?page={}", page + 1))
    } else {
        None
    };
    let previous = if list.previous.is_some() {
        Some(format!("/api/v1/feed?page={}", page - 1))
    } else {
        None
    };

    let response = FeedResponse {
        items: list.items,
        count: list.count,
        page: list.page,
        next,
        previous,
        source: "bff",
    };

    Ok(with_served_by_bff((StatusCode::OK, Json(response)).into_response()))
}

pub async fn create_chirp(headers: HeaderMap, body: Bytes) -> Result<Response, ApiError> {
    let base_url = &EnterpriseConfig::global().chirps_service_url;

    let mut req = s2s_client()
        .base_url(base_url)
        .post("/api/v1/chirps")
        .accept_json()
        .body(body, "application/json");

    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        req = req.header("authorization", auth);
    }
    if let Some(idem) = headers.get("idempotency-key").and_then(|v| v.to_str().ok()) {
        req = req.header("idempotency-key", idem);
    }
    if let Some(tp) = headers.get("traceparent").and_then(|v| v.to_str().ok())
        && std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
            .ok()
            .is_none_or(|v| v.trim().is_empty())
        && std::env::var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
            .ok()
            .is_none_or(|v| v.trim().is_empty())
    {
        req = req.header("traceparent", tp);
        if let Some(ts) = headers.get("tracestate").and_then(|v| v.to_str().ok()) {
            req = req.header("tracestate", ts);
        }
    }

    let upstream = req.send().await.map_err(ApiError::internal)?;
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let retry_after = upstream.header("retry-after").map(str::to_owned);
    let resp_body = upstream.bytes().clone();

    let mut res = (
        status,
        [(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("application/json"),
        )],
        resp_body,
    )
        .into_response();

    if let Some(ra) = retry_after
        && let Ok(hv) = HeaderValue::from_str(&ra)
    {
        res.headers_mut()
            .insert(HeaderName::from_static("retry-after"), hv);
    }

    Ok(with_served_by_bff(res))
}
