use laravel::Application;
use laravel::console::{Commands, Console};

#[derive(clap::Parser)]
#[command(name = "migrate")]
struct Migrate;

#[laravel::console::command]
impl Migrate {
    async fn handle(self, console: &mut Console) -> laravel::Result<u8> {
        crate::s9_orm::migrate().await?;
        console.success("Wave1 S9 schema and seed data ready.");
        Ok(0)
    }
}

#[derive(clap::Parser)]
#[command(name = "serve")]
struct Serve;

#[laravel::console::command(long_running)]
impl Serve {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<u8> {
        if std::env::var("WAVE1_COMMAND")
            .ok()
            .is_some_and(|v| v.eq_ignore_ascii_case("migrate"))
        {
            crate::s9_orm::migrate().await?;
            console.success("Wave1 S9 schema and seed data ready.");
            return Ok(0);
        }

        let track = std::env::var("WAVE1_TRACK").unwrap_or_else(|_| "s5".to_owned());
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let mut bg_handle = None;

        match track.as_str() {
            "s4" => {
                crate::s4_queue::init().await?;
                bg_handle = Some(laravel::task::spawn(crate::s4_queue::run_worker(
                    shutdown_rx,
                )));
            }
            "s7" => {
                crate::s7_streams::init();
            }
            "s5" | "s9" => {}
            other => {
                return Err(laravel::Error::msg(format!(
                    "unsupported WAVE1_TRACK '{other}'"
                )));
            }
        }

        let server_cfg = &app.config().server;
        let bind_addr = format!("{}:{}", server_cfg.host, server_cfg.port);
        let serve_res = app.clone().serve(bind_addr).await;

        let _ = shutdown_tx.send(true);
        if let Some(handle) = bg_handle {
            handle.abort();
        }

        serve_res?;
        Ok(0)
    }
}

pub fn register(commands: &mut Commands) {
    commands.add::<Migrate>().add::<Serve>();
}
