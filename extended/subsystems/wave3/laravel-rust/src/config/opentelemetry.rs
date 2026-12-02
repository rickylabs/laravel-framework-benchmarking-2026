use laravel::config::{Env, opentelemetry::OpenTelemetry};

pub fn opentelemetry(env: &Env) -> OpenTelemetry {
    let otel_enabled = env
        .get::<String>("OTEL_ENABLED")
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    if !otel_enabled {
        return OpenTelemetry::default();
    }

    let mut cfg = OpenTelemetry::from_env(env);
    if cfg.service_name.is_none() {
        cfg.service_name = env
            .get::<String>("SERVICE_NAME")
            .filter(|v| !v.is_empty())
            .or_else(|| Some("wave3-s10-laravel-rust".to_owned()));
    }
    cfg
}
