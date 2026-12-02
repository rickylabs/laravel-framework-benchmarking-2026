use laravel::config::{
    Env,
    database::{ConnectionConfig, Database},
};

pub fn database(env: &Env) -> Database {
    let mut cfg = Database::from_env(env);
    let Some(url) = env
        .get::<String>("DATABASE_URL")
        .filter(|s| !s.is_empty())
    else {
        return cfg;
    };
    let pool_size = env
        .get::<u32>("DB_POOL_SIZE")
        .filter(|v| *v > 0)
        .unwrap_or(25);
    let mut conn_cfg = ConnectionConfig::new(url);
    conn_cfg.max_connections = pool_size;
    cfg.add_connection("postgres", conn_cfg);
    cfg.default = "postgres".to_owned();
    if let Some(conn) = cfg.connections.get_mut(&cfg.default) {
        conn.max_connections = pool_size;
    }
    cfg
}
