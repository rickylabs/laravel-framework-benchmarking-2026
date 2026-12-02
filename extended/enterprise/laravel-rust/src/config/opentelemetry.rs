use laravel::config::{Env, opentelemetry::OpenTelemetry};

pub fn opentelemetry(env: &Env) -> OpenTelemetry {
    let mut cfg = OpenTelemetry::from_env(env);
    if cfg.service_name.is_none() {
        cfg.service_name = env
            .get::<String>("SERVICE_NAME")
            .filter(|v| !v.is_empty())
            .or_else(|| {
                if std::env::args().any(|a| a == "serve-bff") {
                    Some("feed-bff".to_owned())
                } else {
                    Some("chirps-service".to_owned())
                }
            });
    }
    cfg
}
