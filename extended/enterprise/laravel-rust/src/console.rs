use laravel::Application;
use laravel::console::{Commands, Console};

#[derive(clap::Parser)]
#[command(name = "migrate")]
struct Migrate;

#[laravel::console::command]
impl Migrate {
    async fn handle(self, console: &mut Console) -> laravel::Result<u8> {
        crate::schema::migrate_v1().await?;
        console.success("Enterprise v1 schema and seed data ready.");
        Ok(0)
    }
}

#[derive(clap::Parser)]
#[command(name = "migrate-v2")]
struct MigrateV2;

#[laravel::console::command]
impl MigrateV2 {
    async fn handle(self, console: &mut Console) -> laravel::Result<u8> {
        crate::schema::migrate_v2().await?;
        console.success("Enterprise v2 migration applied (chirps.tags).");
        Ok(0)
    }
}

#[derive(clap::Parser)]
#[command(name = "serve-chirps")]
struct ServeChirps;

#[laravel::console::command(long_running)]
impl ServeChirps {
    async fn handle(self, app: &Application, _console: &mut Console) -> laravel::Result<u8> {
        crate::auth::init_revocation_cache().await?;

        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let worker_handle = laravel::task::spawn(crate::outbox::run_worker(shutdown_rx.clone()));
        let rev_handle =
            laravel::task::spawn(crate::auth::run_revocation_subscriber(shutdown_rx.clone()));
        let sse_handle = laravel::task::spawn(
            crate::http::handlers::sse::run_stream_subscriber(shutdown_rx),
        );

        let server_cfg = &app.config().server;
        let bind_addr = format!("{}:{}", server_cfg.host, server_cfg.port);
        let serve_result = app.clone().serve(bind_addr).await;

        let _ = shutdown_tx.send(true);
        worker_handle.abort();
        rev_handle.abort();
        sse_handle.abort();

        serve_result?;
        Ok(0)
    }
}

#[derive(clap::Parser)]
#[command(name = "serve-bff")]
struct ServeBff;

#[laravel::console::command(long_running)]
impl ServeBff {
    async fn handle(self, app: &Application, _console: &mut Console) -> laravel::Result<u8> {
        let server_cfg = &app.config().server;
        let bind_addr = format!("{}:{}", server_cfg.host, server_cfg.port);
        app.clone().serve(bind_addr).await?;
        Ok(0)
    }
}

#[derive(clap::Parser)]
#[command(name = "openapi-export")]
struct OpenApiExport;

#[laravel::console::command]
impl OpenApiExport {
    async fn handle(self, _console: &mut Console) -> laravel::Result<u8> {
        let spec = crate::http::handlers::openapi::openapi_document();
        println!("{}", serde_json::to_string_pretty(&spec)?);
        Ok(0)
    }
}

pub fn register(commands: &mut Commands) {
    commands
        .add::<Migrate>()
        .add::<MigrateV2>()
        .add::<ServeChirps>()
        .add::<ServeBff>()
        .add::<OpenApiExport>();
}
