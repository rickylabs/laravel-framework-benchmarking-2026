use laravel::config::{Env, database::Database};

pub fn database(env: &Env) -> Database {
    let mut cfg = Database::from_env(env);
    if env.get::<u32>("DB_MAX_CONNECTIONS").is_none()
        && let Some(conn) = cfg.connections.get_mut(&cfg.default)
    {
        conn.max_connections = 32;
    }
    cfg
}
