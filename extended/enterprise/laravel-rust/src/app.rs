use laravel::Application;

use crate::console;
use crate::routes;

fn is_bff_process() -> bool {
    std::env::var("SERVICE_NAME")
        .ok()
        .is_some_and(|s| s == "feed-bff")
        || std::env::args().any(|a| a == "serve-bff")
}

pub fn create() -> Application {
    Application::configure()
        .with_config(|config, env| {
            config.app = crate::config::app::app(env);
            config.cache = crate::config::cache::cache(env);
            config.database = crate::config::database::database(env);
            config.opentelemetry = crate::config::opentelemetry::opentelemetry(env);
            config.server = crate::config::server::server(env);
        })
        .with_routing(|routing, _| {
            routing.health("/up");
            if is_bff_process() {
                routing.api(routes::api::register_bff_api);
            } else {
                routing.api(routes::api::register_chirps_api);
            }
        })
        .with_middleware(|middleware, _| {
            middleware.trust_hosts(["*"]);
        })
        .with_commands(|commands, _| {
            console::register(commands);
        })
        .create()
}
