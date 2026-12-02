use laravel::http::Json;
use laravel::routing::Router;
use serde_json::{Value, json};

use crate::{s10_validation, s3_sagas, s6_triggers};

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub fn register(route: &mut Router) {
    route.get("/up", health);

    let track = std::env::var("WAVE3_TRACK").unwrap_or_else(|_| "s3".to_owned());
    match track.as_str() {
        "s3" => {
            route.post("/sagas/publish", s3_sagas::publish);
            route.get("/sagas/{id}", s3_sagas::show);
            route.get("/stats", s3_sagas::stats);
        }
        "s6" => {
            route.post("/webhooks/ingest", s6_triggers::webhook_ingest);
            route.post("/watchers/burst", s6_triggers::watchers_burst);
            route.get("/watchers/stats", s6_triggers::watchers_stats);
            route.get("/cron/stats", s6_triggers::cron_stats);
        }
        "s10" | "s11" => {
            route.post("/echo/validate", s10_validation::echo_validate);
            route.get("/stats", s10_validation::stats);
        }
        _ => {}
    }
}
