use laravel::cache;
use laravel::time::ToSpan;

use crate::models::{ChirpDTO, ChirpListResponse};

const FEED_GEN_KEY: &str = "chirps:feed_gen";

pub async fn current_feed_gen() -> i64 {
    match cache::get::<i64>(FEED_GEN_KEY).await {
        Ok(Some(v)) => v,
        _ => 0,
    }
}

fn chirp_gen_key(id: i64) -> String {
    format!("chirps:chirp_gen:{id}")
}

/// Returns the current generation counter for a single chirp detail key.
pub async fn current_chirp_gen(id: i64) -> i64 {
    match cache::get::<i64>(&chirp_gen_key(id)).await {
        Ok(Some(v)) => v,
        _ => 0,
    }
}

pub fn detail_key(id: i64, generation: i64) -> String {
    format!("chirp:{id}:v{generation}")
}

pub fn feed_page_key(generation: i64, page: i64) -> String {
    format!("chirps:feed:v{generation}:p{page}")
}

/// Reads the current chirp generation before fetching the cached detail payload
/// so callers never store stale SQL rows under a newer generation.
pub async fn get_chirp(id: i64) -> (i64, Option<ChirpDTO>) {
    let generation = current_chirp_gen(id).await;
    let hit = match cache::get::<ChirpDTO>(&detail_key(id, generation)).await {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(error = %err, chirp_id = id, "redis cache get chirp failed");
            None
        }
    };
    (generation, hit)
}

pub async fn put_chirp(generation: i64, chirp: &ChirpDTO) {
    if let Err(err) = cache::put(&detail_key(chirp.id, generation), chirp, 60.seconds()).await {
        tracing::warn!(error = %err, chirp_id = chirp.id, "redis cache put chirp failed");
    }
}

pub async fn get_feed_page(page: i64) -> (i64, Option<ChirpListResponse>) {
    let generation = current_feed_gen().await;
    let hit = match cache::get::<ChirpListResponse>(&feed_page_key(generation, page)).await {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(error = %err, page, "redis cache get feed failed");
            None
        }
    };
    (generation, hit)
}

pub async fn put_feed_page(generation: i64, page: i64, payload: &ChirpListResponse) {
    if let Err(err) = cache::put(&feed_page_key(generation, page), payload, 60.seconds()).await {
        tracing::warn!(error = %err, page, "redis cache put feed failed");
    }
}

pub async fn invalidate_chirp_and_feed(chirp_id: i64) {
    if let Err(err) =
        cache::increment_or_add(&chirp_gen_key(chirp_id), 1, 86_400.seconds()).await
    {
        tracing::warn!(error = %err, chirp_id, "redis cache increment chirp_gen failed");
    }
    if let Err(err) = cache::increment_or_add(FEED_GEN_KEY, 1, 86_400.seconds()).await {
        tracing::warn!(error = %err, chirp_id, "redis cache increment feed_gen failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_versioned_cache_keys() {
        assert_eq!(detail_key(42, 0), "chirp:42:v0");
        assert_eq!(detail_key(42, 3), "chirp:42:v3");
        assert_eq!(chirp_gen_key(42), "chirps:chirp_gen:42");
        assert_eq!(feed_page_key(2, 1), "chirps:feed:v2:p1");
    }
}
