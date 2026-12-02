use laravel::Application;
use laravel::console::{Commands, Console};

#[derive(clap::Parser)]
#[command(name = "serve")]
struct Serve;

#[laravel::console::command(long_running)]
impl Serve {
    async fn handle(self, app: &Application, _console: &mut Console) -> laravel::Result<u8> {
        let track = std::env::var("WAVE2_TRACK").unwrap_or_else(|_| "s1".to_owned());
        match track.as_str() {
            "s1" => crate::s1_frontend::init(),
            "s2" => crate::s2_bff::init(),
            "s8" => crate::s8_auth::init(),
            other => {
                return Err(laravel::Error::msg(format!(
                    "unsupported WAVE2_TRACK '{other}'"
                )));
            }
        }

        let server_cfg = &app.config().server;
        let bind_addr = format!("{}:{}", server_cfg.host, server_cfg.port);
        app.clone().serve(bind_addr).await?;
        Ok(0)
    }
}

pub fn register(commands: &mut Commands) {
    commands.add::<Serve>();
}
