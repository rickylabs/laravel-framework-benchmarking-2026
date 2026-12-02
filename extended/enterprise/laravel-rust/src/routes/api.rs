use laravel::routing::Router;

use crate::http::handlers;

pub fn register_chirps_api(route: &mut Router) {
    route.get("/openapi.json", handlers::openapi::get_spec);

    route.get("/v1/chirps", handlers::chirps::index);
    route.post("/v1/chirps", handlers::chirps::create);
    route.get("/v1/chirps/{id}", handlers::chirps::show);
    route.patch("/v1/chirps/{id}", handlers::chirps::update);

    route.get("/v1/stream/chirps", handlers::sse::stream_chirps);

    route.post("/v1/workflows/publish", handlers::workflows::publish);
    route.get("/v1/workflows/{runId}", handlers::workflows::show);

    route.get("/v1/admin/audit/{chirpId}", handlers::admin::audit);
    route.get("/v1/admin/dlq", handlers::admin::dlq);
    route.post("/v1/admin/tokens/revoke", handlers::admin::revoke_token);
}

pub fn register_bff_api(route: &mut Router) {
    route.get("/openapi.json", handlers::openapi::get_spec);

    route.get("/v1/feed", handlers::bff::feed);
    route.post("/v1/feed/chirps", handlers::bff::create_chirp);
}
