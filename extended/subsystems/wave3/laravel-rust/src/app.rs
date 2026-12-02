use laravel::Application;

use crate::console;
use crate::routes;

pub fn create() -> Application {
    Application::configure()
        .with_config(|config, env| {
            config.app = crate::config::app::app(env);
            config.database = crate::config::database::database(env);
            config.opentelemetry = crate::config::opentelemetry::opentelemetry(env);
            config.server = crate::config::server::server(env);
        })
        .with_routing(|routing, _| {
            routing.routes(routes::register);
        })
        .with_middleware(|middleware, _| {
            middleware.trust_hosts(["*"]);
        })
        .with_commands(|commands, _| {
            console::register(commands);
        })
        .create()
}
