use laravel::config::{Env, cache::Cache};

pub fn cache(env: &Env) -> Cache {
    let mut cfg = Cache::from_env(env);
    if env.get::<String>("CACHE_STORE").is_none() {
        cfg.default = "redis".to_owned();
    }
    cfg
}
