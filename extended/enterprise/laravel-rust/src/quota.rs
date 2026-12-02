use laravel::redis;

use crate::config::enterprise::EnterpriseConfig;
use crate::errors::ApiError;

const SLIDING_WINDOW_LUA: &str = r#"
local max_req = tonumber(ARGV[1])
local win_sec = tonumber(ARGV[2])
if max_req <= 0 then
    return {0, math.max(1, win_sec)}
end
local t = redis.call('TIME')
local now_ms = (tonumber(t[1]) - 1700000000) * 1000 + math.floor(tonumber(t[2]) / 1000)
local win_ms = win_sec * 1000
local cutoff = now_ms - win_ms
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local count = redis.call('ZCARD', KEYS[1])
if count >= max_req then
    local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    local oldest_ms = now_ms
    if oldest[2] then
        oldest_ms = tonumber(oldest[2])
    end
    local wait_ms = (oldest_ms + win_ms) - now_ms
    local retry_after = math.ceil(wait_ms / 1000)
    if retry_after < 1 then
        retry_after = 1
    end
    return {0, retry_after}
end
local seq = redis.call('INCR', KEYS[2])
local member = tostring(now_ms) .. ':' .. tostring(seq)
redis.call('ZADD', KEYS[1], now_ms, member)
redis.call('PEXPIRE', KEYS[1], win_ms + 1000)
redis.call('PEXPIRE', KEYS[2], win_ms + 1000)
return {1, 0}
"#;

pub async fn check_and_consume(principal: &str) -> Result<(), ApiError> {
    let cfg = EnterpriseConfig::global();
    let conn = redis::default_connection().map_err(ApiError::internal)?;
    let key_zset = format!("chirper:quota:{principal}");
    let key_seq = format!("chirper:quota:seq:{principal}");

    let res: Vec<i64> = conn
        .eval(SLIDING_WINDOW_LUA)
        .key(key_zset)
        .key(key_seq)
        .arg(cfg.quota_max_requests)
        .arg(cfg.quota_window_seconds)
        .await
        .map_err(ApiError::internal)?;

    let allowed = res.first().copied().unwrap_or(0);
    let retry_after = res.get(1).copied().unwrap_or(1).max(1) as u64;

    if allowed == 0 {
        return Err(ApiError::RateLimited {
            message: format!(
                "write quota exceeded ({} requests per {}s)",
                cfg.quota_max_requests, cfg.quota_window_seconds
            ),
            retry_after,
        });
    }

    Ok(())
}
