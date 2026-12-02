use laravel::http::Json;
use laravel::routing::Router;
use serde_json::{Value, json};

use crate::{s4_queue, s5_worker, s7_streams, s9_orm};

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub fn register(route: &mut Router) {
    route.get("/up", health);

    let track = std::env::var("WAVE1_TRACK").unwrap_or_else(|_| "s5".to_owned());
    match track.as_str() {
        "s4" => {
            route.post("/enqueue", s4_queue::enqueue);
            route.get("/stats", s4_queue::stats);
            route.get("/dlq", s4_queue::dlq);
        }
        "s5" => {
            route.post("/jobs/cpu", s5_worker::run_cpu);
            route.post("/jobs/io", s5_worker::run_io);
            route.get("/stats", s5_worker::stats);
        }
        "s7" => {
            route.get("/stream", s7_streams::stream);
            route.post("/publish", s7_streams::publish);
            route.post("/revoke", s7_streams::revoke);
            route.get("/stats", s7_streams::stats);
        }
        "s9" => {
            route.get("/orm/pk/{id}", s9_orm::pk);
            route.get("/orm/page", s9_orm::page);
            route.post("/orm/bulk", s9_orm::bulk);
            route.get("/orm/jsonb", s9_orm::jsonb);
            route.post("/orm/lock/{id}", s9_orm::lock);
        }
        _ => {}
    }
}
