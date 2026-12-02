use laravel::Application;
use laravel::console::{Commands, Console};

#[derive(clap::Parser)]
#[command(name = "migrate")]
struct Migrate;

#[laravel::console::command]
impl Migrate {
    async fn handle(self, console: &mut Console) -> laravel::Result<u8> {
        crate::s3_sagas::migrate().await?;
        console.success("Wave 3 S3 saga schema ready.");
        Ok(0)
    }
}

#[derive(clap::Parser)]
#[command(name = "serve")]
struct Serve;

#[laravel::console::command(long_running)]
impl Serve {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<u8> {
        if std::env::var("WAVE3_COMMAND").ok().as_deref() == Some("migrate") {
            crate::s3_sagas::migrate().await?;
            console.success("Wave 3 S3 saga schema ready.");
            return Ok(0);
        }

        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let mut bg_tasks = Vec::new();

        let track = std::env::var("WAVE3_TRACK").unwrap_or_else(|_| "s3".to_owned());
        match track.as_str() {
            "s3" => {
                crate::s3_sagas::migrate().await?;
                bg_tasks.push(laravel::task::spawn(crate::s3_sagas::run_recovery_worker(
                    shutdown_rx,
                )));
            }
            "s6" => {
                crate::s6_triggers::init()?;
                bg_tasks.push(laravel::task::spawn(crate::s6_triggers::run_watcher_loop(
                    shutdown_rx.clone(),
                )));
                bg_tasks.push(laravel::task::spawn(crate::s6_triggers::run_cron_loop(
                    shutdown_rx,
                )));
            }
            "s10" | "s11" => {
                crate::s10_validation::init();
            }
            other => {
                return Err(laravel::Error::msg(format!(
                    "unsupported WAVE3_TRACK '{other}'"
                )));
            }
        }

        let server_cfg = &app.config().server;
        let bind_addr = format!("{}:{}", server_cfg.host, server_cfg.port);
        let serve_result = app.clone().serve(bind_addr).await;

        let _ = shutdown_tx.send(true);
        for task in bg_tasks {
            task.abort();
        }

        serve_result?;
        Ok(0)
    }
}

pub fn register(commands: &mut Commands) {
    commands.add::<Migrate>().add::<Serve>();
}
