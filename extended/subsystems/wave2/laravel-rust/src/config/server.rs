use laravel::config::{Env, server::Server};

pub fn server(env: &Env) -> Server {
    let mut cfg = Server::from_env(env);
    if env.get::<String>("SERVER_HOST").is_none() {
        cfg.host = "0.0.0.0".to_owned();
    }
    if env.get::<u16>("SERVER_PORT").is_none()
        && let Some(port) = env.get::<u16>("PORT")
    {
        cfg.port = port;
    }
    cfg
}
