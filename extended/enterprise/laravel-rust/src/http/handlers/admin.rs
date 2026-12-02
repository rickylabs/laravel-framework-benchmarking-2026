use bytes::Bytes;
use laravel::axum::extract::Path;
use laravel::axum::http::{HeaderMap, StatusCode};
use laravel::db::{self, sqlx::{Postgres, Row}};
use laravel::http::{IntoResponse, Json, Response};
use serde_json::{Value, json};

use crate::auth::{require_admin_headers, revoke_token as revoke_token_global};
use crate::errors::ApiError;
use crate::models::{AuditResponse, DlqItem, DlqResponse, RawRevokeTokenInput};

pub async fn audit(
    Path(raw_chirp_id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_admin_headers(&headers).await?;

    let chirp_id = raw_chirp_id
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| ApiError::NotFound("audit record not found".to_owned()))?;

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let row = pg
        .query(
            "SELECT chirp_id, status, trace_id, attempts
             FROM audit_log
             WHERE chirp_id = $1",
        )
        .bind(chirp_id)
        .select_one()
        .await?
        .ok_or_else(|| ApiError::NotFound("audit record not found".to_owned()))?;

    let resp = AuditResponse {
        chirp_id: row.try_get("chirp_id")?,
        status: row.try_get("status")?,
        trace_id: row.try_get("trace_id")?,
        attempts: row.try_get("attempts")?,
    };
    Ok((StatusCode::OK, Json(resp)).into_response())
}

pub async fn dlq(headers: HeaderMap) -> Result<Response, ApiError> {
    require_admin_headers(&headers).await?;

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let rows = pg
        .query(
            "SELECT id, chirp_id, attempts, last_error, payload
             FROM dead_letter_jobs
             ORDER BY id DESC
             LIMIT 100",
        )
        .select()
        .await?;

    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(DlqItem {
            id: row.try_get("id")?,
            chirp_id: row.try_get("chirp_id")?,
            attempts: row.try_get("attempts")?,
            last_error: row.try_get("last_error")?,
            payload: row.try_get("payload")?,
        });
    }

    Ok((StatusCode::OK, Json(DlqResponse { items })).into_response())
}

pub async fn revoke_token(headers: HeaderMap, body: Bytes) -> Result<Response, ApiError> {
    require_admin_headers(&headers).await?;

    let raw: RawRevokeTokenInput = serde_json::from_slice(&body)?;
    let token_val = raw
        .token
        .ok_or_else(|| ApiError::Validation("token is required".to_owned()))?;
    let token_str = token_val
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::Validation("token must be a non-empty string".to_owned()))?;

    let _ = Value::String(token_str.to_owned());
    revoke_token_global(token_str).await?;

    Ok((StatusCode::OK, Json(json!({ "revoked": true }))).into_response())
}
