use bytes::Bytes;
use laravel::axum::extract::Path;
use laravel::axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use laravel::db::{self, Transaction, sqlx::{Postgres, Row}};
use laravel::http::{IntoResponse, Json, Response};
use serde_json::{Value, json};

use crate::auth::{require_writer_headers, sha256_hex};
use crate::cache_service;
use crate::errors::ApiError;
use crate::http::handlers::sse;
use crate::models::{
    AuthorDTO, ChirpDTO, ChirpListResponse, RawCreateChirpInput, RawUpdateChirpInput,
    ValidatedCreateChirp,
};
use crate::outbox;
use crate::quota;

const PER_PAGE: i64 = 50;

pub fn parse_page_query(uri: &Uri) -> i64 {
    let Some(q) = uri.query() else {
        return 1;
    };
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == "page"
            && let Ok(n) = v.parse::<i64>()
            && n >= 1
        {
            return n;
        }
    }
    1
}

fn json_with_cache_header<T: serde::Serialize>(
    value: &T,
    cache_status: &'static str,
) -> Response {
    let mut res = (StatusCode::OK, Json(value)).into_response();
    res.headers_mut().insert(
        HeaderName::from_static("x-cache"),
        HeaderValue::from_static(cache_status),
    );
    res
}

fn row_to_chirp(row: &laravel::db::sqlx::postgres::PgRow) -> Result<ChirpDTO, ApiError> {
    let author_id: i64 = row.try_get("author_id")?;
    let username: String = row.try_get("username")?;
    Ok(ChirpDTO {
        id: row.try_get("id")?,
        text: row.try_get("text")?,
        author_id,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        tags: row.try_get("tags")?,
        author: AuthorDTO {
            id: author_id,
            username,
        },
    })
}

pub async fn index(uri: Uri) -> Result<Response, ApiError> {
    let page = parse_page_query(&uri);

    let (generation, cached) = cache_service::get_feed_page(page).await;
    if let Some(cached) = cached {
        return Ok(json_with_cache_header(&cached, "HIT"));
    }

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let count: i64 = pg
        .query("SELECT COUNT(*)::bigint FROM chirps WHERE status = 'published'")
        .scalar()
        .await?
        .unwrap_or(0);

    let offset = (page - 1).saturating_mul(PER_PAGE);
    let rows = pg
        .query(
            "SELECT c.id, c.text, c.author_id,
                    to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                    to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at,
                    to_jsonb(c)->>'tags' AS tags,
                    a.username
             FROM chirps c
             JOIN authors a ON a.id = c.author_id
             WHERE c.status = 'published'
             ORDER BY c.id DESC
             LIMIT $1 OFFSET $2",
        )
        .bind(PER_PAGE)
        .bind(offset)
        .select()
        .await?;

    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(row_to_chirp(row)?);
    }

    let next = if page.saturating_mul(PER_PAGE) < count {
        Some(format!("/api/v1/chirps?page={}", page + 1))
    } else {
        None
    };
    let previous = if page > 1 {
        Some(format!("/api/v1/chirps?page={}", page - 1))
    } else {
        None
    };

    let response = ChirpListResponse {
        items,
        count,
        page,
        per_page: PER_PAGE,
        next,
        previous,
    };

    cache_service::put_feed_page(generation, page, &response).await;
    Ok(json_with_cache_header(&response, "MISS"))
}

pub async fn show(Path(raw_id): Path<String>) -> Result<Response, ApiError> {
    let id = raw_id
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;

    let (generation, cached) = cache_service::get_chirp(id).await;
    if let Some(cached) = cached {
        return Ok(json_with_cache_header(&cached, "HIT"));
    }

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let row = pg
        .query(
            "SELECT c.id, c.text, c.author_id,
                    to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                    to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at,
                    to_jsonb(c)->>'tags' AS tags,
                    a.username
             FROM chirps c
             JOIN authors a ON a.id = c.author_id
             WHERE c.id = $1 AND c.status = 'published'",
        )
        .bind(id)
        .select_one()
        .await?
        .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;

    let dto = row_to_chirp(&row)?;
    cache_service::put_chirp(generation, &dto).await;
    Ok(json_with_cache_header(&dto, "MISS"))
}

fn validate_create_input(body: &[u8]) -> Result<ValidatedCreateChirp, ApiError> {
    let raw: RawCreateChirpInput = serde_json::from_slice(body)?;
    let text_val = raw
        .text
        .ok_or_else(|| ApiError::Validation("text is required".to_owned()))?;
    let text_str = text_val
        .as_str()
        .ok_or_else(|| ApiError::Validation("text must be a string".to_owned()))?;
    let trimmed = text_str.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > 280 {
        return Err(ApiError::Validation(
            "text trimmed length must be between 1 and 280 characters".to_owned(),
        ));
    }

    let author_id = match raw.author_id {
        None | Some(Value::Null) => 1_i64,
        Some(Value::Number(n)) => n
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or_else(|| ApiError::Validation("authorId must be a positive integer".to_owned()))?,
        Some(_) => {
            return Err(ApiError::Validation(
                "authorId must be a positive integer".to_owned(),
            ));
        }
    };

    let poison_job = match raw.poison_job {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => b,
        Some(_) => {
            return Err(ApiError::Validation(
                "poisonJob must be a boolean".to_owned(),
            ));
        }
    };

    let tags = match raw.tags {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s),
        Some(_) => {
            return Err(ApiError::Validation(
                "tags must be a string or null".to_owned(),
            ));
        }
    };

    Ok(ValidatedCreateChirp {
        text: trimmed.to_owned(),
        author_id,
        poison_job,
        tags,
    })
}

fn canonical_payload_hash(v: &ValidatedCreateChirp) -> String {
    let canonical = json!({
        "authorId": v.author_id,
        "poisonJob": v.poison_job,
        "tags": v.tags,
        "text": v.text,
    });
    sha256_hex(&canonical.to_string())
}

fn decode_idempotency_row(
    row: Option<laravel::db::sqlx::postgres::PgRow>,
    req_hash: &str,
) -> Result<Option<(StatusCode, Value)>, ApiError> {
    let Some(row) = row else {
        return Ok(None);
    };

    let saved_hash: String = row.try_get("request_hash")?;
    if saved_hash != req_hash {
        return Err(ApiError::IdempotencyConflict(
            "Idempotency-Key reused with different payload".to_owned(),
        ));
    }

    let status_code: i32 = row.try_get("status_code")?;
    let response_json: Value = row.try_get("response_json")?;
    let status = StatusCode::from_u16(status_code as u16).unwrap_or(StatusCode::OK);
    Ok(Some((status, response_json)))
}

async fn lookup_idempotency(
    pg: &laravel::db::Connection<Postgres>,
    principal: &str,
    idem_key: &str,
    req_hash: &str,
) -> Result<Option<(StatusCode, Value)>, ApiError> {
    let row = pg
        .query(
            "SELECT request_hash, status_code, response_json
             FROM idempotency_keys
             WHERE principal = $1 AND idem_key = $2",
        )
        .use_write_connection()
        .bind(principal)
        .bind(idem_key)
        .select_one()
        .await?;

    decode_idempotency_row(row, req_hash)
}

async fn lookup_idempotency_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    principal: &str,
    idem_key: &str,
    req_hash: &str,
) -> Result<Option<(StatusCode, Value)>, ApiError> {
    let row = tx
        .query(
            "SELECT request_hash, status_code, response_json
             FROM idempotency_keys
             WHERE principal = $1 AND idem_key = $2",
        )
        .bind(principal)
        .bind(idem_key)
        .select_one()
        .await?;

    decode_idempotency_row(row, req_hash)
}

pub async fn create(headers: HeaderMap, body: Bytes) -> Result<Response, ApiError> {
    let user = require_writer_headers(&headers).await?;
    let input = validate_create_input(&body)?;

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let author_username: String = pg
        .query("SELECT username FROM authors WHERE id = $1")
        .bind(input.author_id)
        .scalar::<String>()
        .await?
        .ok_or_else(|| ApiError::Validation("authorId does not exist".to_owned()))?;

    let idem_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    let req_hash = canonical_payload_hash(&input);

    if let Some(key) = idem_key.as_deref()
        && let Some((status, payload)) =
            lookup_idempotency(&pg, user.principal, key, &req_hash).await?
    {
        return Ok((status, Json(payload)).into_response());
    }

    if idem_key.is_none() {
        quota::check_and_consume(user.principal).await?;
    }

    let (traceparent, tracestate, _trace_id) = outbox::capture_current_trace_headers();

    let mut tx = pg.begin().await?;

    if let Some(key) = idem_key.as_deref() {
        // Serialize concurrent writers sharing `(principal, idem_key)` before allocating
        // any chirp/outbox/stream sequences so replays and conflicts never waste IDs.
        tx.query(
            "SELECT pg_advisory_xact_lock(hashtextextended(($1 || ':' || $2)::text, 0::bigint))",
        )
        .bind(user.principal)
        .bind(key)
        .statement()
        .await?;

        if let Some((status, payload)) =
            lookup_idempotency_in_tx(&mut tx, user.principal, key, &req_hash).await?
        {
            drop(tx);
            return Ok((status, Json(payload)).into_response());
        }

        quota::check_and_consume(user.principal).await?;
    }

    let chirp_row = if let Some(tags) = input.tags.as_deref() {
        tx.query(
            "INSERT INTO chirps (text, author_id, status, tags)
             VALUES ($1, $2, 'published', $3)
             RETURNING id, text, author_id,
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(&input.text)
        .bind(input.author_id)
        .bind(tags)
        .insert_returning()
        .await?
    } else {
        tx.query(
            "INSERT INTO chirps (text, author_id, status)
             VALUES ($1, $2, 'published')
             RETURNING id, text, author_id,
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(&input.text)
        .bind(input.author_id)
        .insert_returning()
        .await?
    }
    .ok_or_else(|| ApiError::Internal("insert chirp returned no row".to_owned()))?;

    let dto = ChirpDTO {
        id: chirp_row.try_get("id")?,
        text: chirp_row.try_get("text")?,
        author_id: chirp_row.try_get("author_id")?,
        created_at: chirp_row.try_get("created_at")?,
        updated_at: chirp_row.try_get("updated_at")?,
        tags: input.tags.clone(),
        author: AuthorDTO {
            id: input.author_id,
            username: author_username,
        },
    };
    let payload_val = serde_json::to_value(&dto).map_err(ApiError::internal)?;

    outbox::insert_outbox_event(
        &mut tx,
        dto.id,
        &payload_val,
        input.poison_job,
        traceparent.as_deref(),
        tracestate.as_deref(),
    )
    .await?;

    let stream_row = tx
        .query(
            "INSERT INTO stream_events (event_type, chirp_id, payload)
             VALUES ('chirp.created', $1, $2)
             RETURNING seq",
        )
        .bind(dto.id)
        .bind(payload_val.clone())
        .insert_returning()
        .await?
        .ok_or_else(|| ApiError::Internal("insert stream_events returned no seq".to_owned()))?;
    let seq: i64 = stream_row.try_get("seq")?;

    if let Some(key) = idem_key.as_deref() {
        let claimed = tx
            .query(
                "INSERT INTO idempotency_keys (principal, idem_key, request_hash, status_code, response_json)
                 VALUES ($1, $2, $3, 201, $4)
                 ON CONFLICT (principal, idem_key) DO NOTHING
                 RETURNING idem_key",
            )
            .bind(user.principal)
            .bind(key)
            .bind(&req_hash)
            .bind(payload_val)
            .insert_returning()
            .await?;

        if claimed.is_none() {
            drop(tx);
            if let Some((status, payload)) =
                lookup_idempotency(&pg, user.principal, key, &req_hash).await?
            {
                return Ok((status, Json(payload)).into_response());
            }
            return Err(ApiError::IdempotencyConflict(
                "Idempotency-Key conflict".to_owned(),
            ));
        }
    }

    tx.commit().await?;

    cache_service::invalidate_chirp_and_feed(dto.id).await;
    sse::publish_chirp_created(seq, &dto).await;
    outbox::wake_workers().await;

    Ok((StatusCode::CREATED, Json(dto)).into_response())
}

pub async fn update(
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    require_writer_headers(&headers).await?;

    let id = raw_id
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;

    let raw: RawUpdateChirpInput = serde_json::from_slice(&body)?;
    let text_val = raw
        .text
        .ok_or_else(|| ApiError::Validation("text is required".to_owned()))?;
    let text_str = text_val
        .as_str()
        .ok_or_else(|| ApiError::Validation("text must be a string".to_owned()))?;
    let trimmed = text_str.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > 280 {
        return Err(ApiError::Validation(
            "text trimmed length must be between 1 and 280 characters".to_owned(),
        ));
    }

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let updated = pg
        .query(
            "UPDATE chirps
             SET text = $1, updated_at = NOW()
             WHERE id = $2 AND status = 'published'
             RETURNING id",
        )
        .bind(trimmed)
        .bind(id)
        .update_returning()
        .await?;

    if updated.is_none() {
        return Err(ApiError::NotFound("chirp not found".to_owned()));
    }

    let row = pg
        .query(
            "SELECT c.id, c.text, c.author_id,
                    to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                    to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at,
                    to_jsonb(c)->>'tags' AS tags,
                    a.username
             FROM chirps c
             JOIN authors a ON a.id = c.author_id
             WHERE c.id = $1 AND c.status = 'published'",
        )
        .use_write_connection()
        .bind(id)
        .select_one()
        .await?
        .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;

    let dto = row_to_chirp(&row)?;
    cache_service::invalidate_chirp_and_feed(id).await;

    Ok((StatusCode::OK, Json(dto)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_chirp_payload_rules() {
        assert!(validate_create_input(br#"{"text":"   "}"#).is_err());
        assert!(validate_create_input(br#"{"text":123}"#).is_err());
        assert!(validate_create_input(br#"{"text":"hi","authorId":"x"}"#).is_err());
        assert!(validate_create_input(br#"{"text":"hi","authorId":0}"#).is_err());
        let too_long = format!(r#"{{"text":"{}"}}"#, "a".repeat(281));
        assert!(validate_create_input(too_long.as_bytes()).is_err());

        let ok = validate_create_input(br#"{"text":" hello world ","tags":"v2,release"}"#).unwrap();
        assert_eq!(ok.text, "hello world");
        assert_eq!(ok.author_id, 1);
        assert!(!ok.poison_job);
        assert_eq!(ok.tags.as_deref(), Some("v2,release"));
    }

    #[test]
    fn canonical_hash_distinguishes_payloads() {
        let a = validate_create_input(br#"{"text":"same"}"#).unwrap();
        let b = validate_create_input(br#"{"text":"same","authorId":1,"poisonJob":false}"#).unwrap();
        let c = validate_create_input(br#"{"text":"different"}"#).unwrap();
        assert_eq!(canonical_payload_hash(&a), canonical_payload_hash(&b));
        assert_ne!(canonical_payload_hash(&a), canonical_payload_hash(&c));
    }

    #[test]
    fn parses_page_query_defaults() {
        let u1: Uri = "/api/v1/chirps".parse().unwrap();
        assert_eq!(parse_page_query(&u1), 1);
        let u2: Uri = "/api/v1/chirps?page=3".parse().unwrap();
        assert_eq!(parse_page_query(&u2), 3);
        let u3: Uri = "/api/v1/chirps?page=0".parse().unwrap();
        assert_eq!(parse_page_query(&u3), 1);
    }
}
