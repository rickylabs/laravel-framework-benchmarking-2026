use laravel::http::Json;
use laravel::routing::Router;
use serde_json::{Value, json};

use crate::{s1_frontend, s2_bff, s8_auth};

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub fn register(route: &mut Router) {
    route.get("/up", health);

    let track = std::env::var("WAVE2_TRACK").unwrap_or_else(|_| "s1".to_owned());
    match track.as_str() {
        "s1" => {
            route.get("/", s1_frontend::index);
            route.get("/chirps/{id}", s1_frontend::show);
            route.get("/stream", s1_frontend::stream);
            route.get("/events", s1_frontend::events);
            route.post("/publish", s1_frontend::publish);
            route.get("/assets/app.js", s1_frontend::asset_js);
            route.get("/assets/app.css", s1_frontend::asset_css);
        }
        "s2" => {
            route.get("/internal/feed", s2_bff::internal_feed);
            route.get("/internal/authors/{id}/stats", s2_bff::internal_author_stats);
            route.get("/internal/notifications/unread", s2_bff::internal_unread);
            route.get("/bff/dashboard", s2_bff::dashboard);
            route.post("/bff/invalidate", s2_bff::invalidate);
            route.get("/stats", s2_bff::stats);
        }
        "s8" => {
            route.get("/public/ping", s8_auth::public_ping);
            route.post("/auth/issue", s8_auth::issue);
            route.post("/auth/revoke", s8_auth::revoke);
            route.get("/protected/chirps", s8_auth::protected_chirps);
            route.get("/protected/admin", s8_auth::protected_admin);
            route.get("/protected/stream", s8_auth::protected_stream);
            route.post("/protected/publish", s8_auth::protected_publish);
            route.get("/stats", s8_auth::stats);
        }
        _ => {}
    }
}
