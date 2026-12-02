use laravel::axum::http::StatusCode;
use laravel::http::{IntoResponse, Json};
use serde_json::json;

pub async fn up() -> impl IntoResponse {
    (StatusCode::OK, Json(json!({ "ok": true })))
}
