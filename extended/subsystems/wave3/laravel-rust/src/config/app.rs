use laravel::config::{Env, app::App};

pub fn app(env: &Env) -> App {
    let mut cfg = App::from_env(env);
    let track = env
        .get::<String>("WAVE3_TRACK")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "s3".to_owned());
    cfg.name = format!("wave3-laravel-rust-{track}");
    cfg
}
