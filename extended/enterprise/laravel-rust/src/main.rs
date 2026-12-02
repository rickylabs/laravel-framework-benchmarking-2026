use std::process::ExitCode;

fn main() -> ExitCode {
    chirper_enterprise::app::create().run()
}
