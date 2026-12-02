use laravel::config::{Env, app::App};

pub fn app(env: &Env) -> App {
    let mut cfg = App::from_env(env);
    let track = env
        .get::<String>("WAVE1_TRACK")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "s5".to_owned());
    cfg.name = format!("wave1-laravel-rust-{track}");
    cfg
}
