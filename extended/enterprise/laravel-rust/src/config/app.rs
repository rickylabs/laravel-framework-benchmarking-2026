use laravel::config::{Env, app::App};

pub fn app(env: &Env) -> App {
    let mut cfg = App::from_env(env);
    if let Some(service_name) = env.get::<String>("SERVICE_NAME")
        && !service_name.is_empty()
    {
        cfg.name = service_name;
    } else if std::env::args().any(|a| a == "serve-bff") {
        cfg.name = "feed-bff".to_owned();
    } else {
        cfg.name = "chirps-service".to_owned();
    }
    cfg
}
