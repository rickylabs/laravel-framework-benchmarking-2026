use laravel::config::{Env, app::App};

pub fn app(env: &Env) -> App {
    let mut cfg = App::from_env(env);
    let track = env
        .get::<String>("WAVE2_TRACK")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "s1".to_owned());
    cfg.name = format!("wave2-laravel-rust-{track}");
    cfg
}
