use bytes::Bytes;
use laravel::axum::extract::Path;
use laravel::axum::http::{HeaderMap, StatusCode};
use laravel::db::{self, sqlx::Postgres};
use laravel::http::{IntoResponse, Json, Response};
use laravel::workflow::RunId;
use serde_json::Value;

use crate::auth::require_writer_headers;
use crate::errors::ApiError;
use crate::models::RawWorkflowPublishInput;
use crate::workflow_publish;

pub async fn publish(headers: HeaderMap, body: Bytes) -> Result<Response, ApiError> {
    require_writer_headers(&headers).await?;

    let raw: RawWorkflowPublishInput = serde_json::from_slice(&body)?;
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

    let fail_at_step = match raw.fail_at_step {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s == "index" || s == "notify" => Some(s),
        Some(_) => {
            return Err(ApiError::Validation(
                "failAtStep must be 'index' or 'notify'".to_owned(),
            ));
        }
    };

    let pg = db::default_connection()?.typed::<Postgres>()?;
    let exists: bool = pg
        .query("SELECT EXISTS(SELECT 1 FROM authors WHERE id = $1)")
        .bind(author_id)
        .scalar()
        .await?
        .unwrap_or(false);
    if !exists {
        return Err(ApiError::Validation("authorId does not exist".to_owned()));
    }

    let result =
        workflow_publish::run_publish_workflow(trimmed.to_owned(), author_id, fail_at_step).await?;
    let status = if result.state == "completed" {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(result)).into_response())
}

pub async fn show(Path(raw_run_id): Path<String>) -> Result<Response, ApiError> {
    let run_id = raw_run_id
        .parse::<RunId>()
        .map_err(|_| ApiError::NotFound("workflow run not found".to_owned()))?;
    let result = workflow_publish::get_workflow_status(run_id)
        .await?
        .ok_or_else(|| ApiError::NotFound("workflow run not found".to_owned()))?;
    Ok((StatusCode::OK, Json(result)).into_response())
}
