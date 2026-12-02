use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct EnterpriseConfig {
    pub reader_token: String,
    pub writer_token: String,
    pub writer2_token: String,
    pub admin_token: String,
    pub quota_max_requests: i64,
    pub quota_window_seconds: i64,
    pub chirps_service_url: String,
}

static CONFIG: OnceLock<EnterpriseConfig> = OnceLock::new();

impl EnterpriseConfig {
    pub fn global() -> &'static Self {
        CONFIG.get_or_init(Self::from_env)
    }

    pub fn from_env() -> Self {
        let reader_token = env_or("READER_TOKEN", "tok-reader");
        let writer_token = env_or("WRITER_TOKEN", "tok-writer");
        let writer2_token = env_or("WRITER2_TOKEN", "tok-writer-2");
        let admin_token = env_or("ADMIN_TOKEN", "tok-admin");

        let quota_max_requests = std::env::var("QUOTA_MAX_REQUESTS")
            .ok()
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(10_000);
        let quota_window_seconds = std::env::var("QUOTA_WINDOW_SECONDS")
            .ok()
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(60);

        let chirps_service_url = env_or("CHIRPS_SERVICE_URL", "http://chirps-1:8000");

        Self {
            reader_token,
            writer_token,
            writer2_token,
            admin_token,
            quota_max_requests,
            quota_window_seconds,
            chirps_service_url,
        }
    }
}

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.to_owned())
}
