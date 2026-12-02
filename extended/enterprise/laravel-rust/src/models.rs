use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorDTO {
    pub id: i64,
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChirpDTO {
    pub id: i64,
    pub text: String,
    pub author_id: i64,
    pub created_at: String,
    pub updated_at: String,
    pub tags: Option<String>,
    pub author: AuthorDTO,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChirpListResponse {
    pub items: Vec<ChirpDTO>,
    pub count: i64,
    pub page: i64,
    pub per_page: i64,
    pub next: Option<String>,
    pub previous: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedResponse {
    pub items: Vec<ChirpDTO>,
    pub count: i64,
    pub page: i64,
    pub next: Option<String>,
    pub previous: Option<String>,
    pub source: &'static str,
}

#[derive(Debug, Deserialize)]
pub struct RawCreateChirpInput {
    pub text: Option<Value>,
    #[serde(alias = "author_id", rename = "authorId")]
    pub author_id: Option<Value>,
    #[serde(alias = "poison_job", rename = "poisonJob")]
    pub poison_job: Option<Value>,
    pub tags: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct ValidatedCreateChirp {
    pub text: String,
    pub author_id: i64,
    pub poison_job: bool,
    pub tags: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RawUpdateChirpInput {
    pub text: Option<Value>,
}

#[derive(Debug, Deserialize)]
pub struct RawWorkflowPublishInput {
    pub text: Option<Value>,
    #[serde(alias = "author_id", rename = "authorId")]
    pub author_id: Option<Value>,
    #[serde(alias = "fail_at_step", rename = "failAtStep")]
    pub fail_at_step: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowRunResponse {
    pub id: String,
    pub chirp_id: i64,
    pub state: String,
    pub steps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditResponse {
    pub chirp_id: i64,
    pub status: String,
    pub trace_id: String,
    pub attempts: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DlqItem {
    pub id: i64,
    pub chirp_id: i64,
    pub attempts: i32,
    pub last_error: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DlqResponse {
    pub items: Vec<DlqItem>,
}

#[derive(Debug, Deserialize)]
pub struct RawRevokeTokenInput {
    pub token: Option<Value>,
}
