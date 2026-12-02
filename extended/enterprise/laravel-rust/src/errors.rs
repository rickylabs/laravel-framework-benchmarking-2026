use bytes::Bytes;
use laravel::axum::http::{HeaderName, HeaderValue, StatusCode};
use laravel::http::{IntoResponse, Json, Response};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct ErrorBody<'a> {
    pub code: &'a str,
    pub message: &'a str,
}

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("{0}")]
    Unauthorized(String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    IdempotencyConflict(String),
    #[error("{message}")]
    RateLimited { message: String, retry_after: u64 },
    #[error("upstream error status {status}")]
    Upstream {
        status: StatusCode,
        body: Bytes,
        retry_after: Option<String>,
        served_by_bff: bool,
    },
    #[error("{0}")]
    Internal(String),
}

impl ApiError {
    pub fn internal(err: impl std::fmt::Display) -> Self {
        tracing::error!(error = %err, "internal error");
        Self::Internal("internal server error".to_owned())
    }
}

impl From<laravel::Error> for ApiError {
    fn from(err: laravel::Error) -> Self {
        Self::internal(err)
    }
}

impl From<laravel::db::sqlx::Error> for ApiError {
    fn from(err: laravel::db::sqlx::Error) -> Self {
        Self::internal(err)
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(err: serde_json::Error) -> Self {
        Self::Validation(format!("invalid JSON payload: {err}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        match self {
            Self::Unauthorized(msg) => (
                StatusCode::UNAUTHORIZED,
                Json(ErrorBody {
                    code: "UNAUTHORIZED",
                    message: &msg,
                }),
            )
                .into_response(),
            Self::Forbidden(msg) => (
                StatusCode::FORBIDDEN,
                Json(ErrorBody {
                    code: "FORBIDDEN",
                    message: &msg,
                }),
            )
                .into_response(),
            Self::Validation(msg) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ErrorBody {
                    code: "VALIDATION_ERROR",
                    message: &msg,
                }),
            )
                .into_response(),
            Self::NotFound(msg) => (
                StatusCode::NOT_FOUND,
                Json(ErrorBody {
                    code: "NOT_FOUND",
                    message: &msg,
                }),
            )
                .into_response(),
            Self::IdempotencyConflict(msg) => (
                StatusCode::CONFLICT,
                Json(ErrorBody {
                    code: "IDEMPOTENCY_CONFLICT",
                    message: &msg,
                }),
            )
                .into_response(),
            Self::RateLimited {
                message,
                retry_after,
            } => {
                let mut res = (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(ErrorBody {
                        code: "RATE_LIMITED",
                        message: &message,
                    }),
                )
                    .into_response();
                let secs = retry_after.max(1).to_string();
                if let Ok(hv) = HeaderValue::from_str(&secs) {
                    res.headers_mut()
                        .insert(HeaderName::from_static("retry-after"), hv);
                }
                res
            }
            Self::Upstream {
                status,
                body,
                retry_after,
                served_by_bff,
            } => {
                let mut res = (
                    status,
                    [(
                        HeaderName::from_static("content-type"),
                        HeaderValue::from_static("application/json"),
                    )],
                    body,
                )
                    .into_response();
                if let Some(ra) = retry_after
                    && let Ok(hv) = HeaderValue::from_str(&ra)
                {
                    res.headers_mut()
                        .insert(HeaderName::from_static("retry-after"), hv);
                }
                if served_by_bff {
                    res.headers_mut().insert(
                        HeaderName::from_static("x-served-by"),
                        HeaderValue::from_static("feed-bff"),
                    );
                }
                res
            }
            Self::Internal(msg) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    code: "INTERNAL_ERROR",
                    message: &msg,
                }),
            )
                .into_response(),
        }
    }
}
