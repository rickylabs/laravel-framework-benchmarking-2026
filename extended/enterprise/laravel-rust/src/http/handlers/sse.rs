use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;
use laravel::axum::http::{HeaderMap, Uri};
use laravel::db::{self, sqlx::{Postgres, Row}};
use laravel::http::Json;
use laravel::http::sse::{Event, EventStream};
use laravel::redis;
use laravel::time::ToSpan;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, watch};

use crate::auth::{AuthRegistry, authenticate_headers, is_token_revoked};
use crate::errors::ApiError;
use crate::models::ChirpDTO;

pub const STREAM_CHANNEL: &str = "chirper:stream:events";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamBroadcastMsg {
    pub seq: i64,
    pub event_type: String,
    pub payload: Value,
}

static LIVE_STREAM_TX: OnceLock<broadcast::Sender<StreamBroadcastMsg>> = OnceLock::new();

fn live_tx() -> &'static broadcast::Sender<StreamBroadcastMsg> {
    LIVE_STREAM_TX.get_or_init(|| {
        let (tx, _) = broadcast::channel(512);
        tx
    })
}

pub async fn publish_chirp_created(seq: i64, dto: &ChirpDTO) {
    let Ok(payload) = serde_json::to_value(dto) else {
        return;
    };
    let msg = StreamBroadcastMsg {
        seq,
        event_type: "chirp.created".to_owned(),
        payload,
    };
    let _ = live_tx().send(msg.clone());
    if let Ok(conn) = redis::default_connection()
        && let Err(err) = conn.publish(STREAM_CHANNEL, &msg).await
    {
        tracing::warn!(error = %err, seq, "failed publishing sse event to redis");
    }
}

pub async fn run_stream_subscriber(mut shutdown: watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        let sub = match redis::default_connection() {
            Ok(c) => c.subscribe(STREAM_CHANNEL).await,
            Err(err) => Err(err),
        };
        match sub {
            Ok(mut stream) => loop {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    msg = stream.next() => {
                        match msg {
                            Some(m) => {
                                if let Ok(parsed) = m.json::<StreamBroadcastMsg>() {
                                    let _ = live_tx().send(parsed);
                                }
                            }
                            None => {
                                tracing::warn!("redis sse pubsub ended; reconnecting");
                                break;
                            }
                        }
                    }
                }
            },
            Err(err) => {
                tracing::warn!(error = %err, "failed subscribing to redis sse channel");
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                }
            }
        }
    }
}

fn parse_after_cursor(headers: &HeaderMap, uri: &Uri) -> Result<Option<i64>, ApiError> {
    if let Some(last_id) = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        && let Ok(parsed) = last_id.parse::<i64>()
    {
        return Ok(Some(parsed));
    }

    if let Some(q) = uri.query() {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=')
                && k == "after"
            {
                let v = v.trim();
                if v.is_empty() {
                    return Ok(None);
                }
                let parsed = v.parse::<i64>().map_err(|_| {
                    ApiError::Validation("after query parameter must be an integer".to_owned())
                })?;
                return Ok(Some(parsed));
            }
        }
    }
    Ok(None)
}

async fn drain_missed_events(
    cursor: &mut i64,
    sse: &laravel::http::sse::Sender,
) -> laravel::Result<bool> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    loop {
        let rows = pg
            .query(
                "SELECT seq, event_type, payload
                 FROM stream_events
                 WHERE seq > $1
                   AND txid < pg_snapshot_xmin(pg_current_snapshot())
                 ORDER BY seq ASC
                 LIMIT 200",
            )
            .bind(*cursor)
            .select()
            .await?;
        if rows.is_empty() {
            return Ok(true);
        }
        for row in rows {
            let seq: i64 = row.try_get("seq")?;
            let event_type: String = row.try_get("event_type")?;
            let payload: Value = row.try_get("payload")?;
            if sse
                .send(Event::new(event_type, Json(payload)).id(seq.to_string()))
                .await
                .is_err()
            {
                return Ok(false);
            }
            *cursor = seq;
        }
    }
}

pub async fn stream_chirps(headers: HeaderMap, uri: Uri) -> Result<EventStream, ApiError> {
    let user = authenticate_headers(&headers).await?;
    let mut rev_rx = AuthRegistry::global().subscribe();
    let mut live_rx = live_tx().subscribe();

    if is_token_revoked(&user.token_hash).await? {
        return Err(ApiError::Unauthorized("bearer token has been revoked".to_owned()));
    }

    let mut cursor = match parse_after_cursor(&headers, &uri)? {
        Some(after) => after,
        None => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            pg.query(
                "SELECT COALESCE(MAX(seq), 0)::bigint
                 FROM stream_events
                 WHERE txid < pg_snapshot_xmin(pg_current_snapshot())",
            )
            .scalar::<i64>()
            .await?
            .unwrap_or(0)
        }
    };

    let token_hash = user.token_hash;
    Ok(EventStream::channel(async move |sse| {
        if !drain_missed_events(&mut cursor, &sse).await? {
            return Ok(());
        }

        let mut poll = tokio::time::interval(Duration::from_millis(100));
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut revoke_ticks: u8 = 0;

        loop {
            tokio::select! {
                biased;
                rev = rev_rx.recv() => {
                    match rev {
                        Ok(revoked_hash) if revoked_hash == token_hash => {
                            return Ok(());
                        }
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            if AuthRegistry::global().is_revoked_local(&token_hash) {
                                return Ok(());
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => return Ok(()),
                    }
                }
                live = live_rx.recv() => {
                    match live {
                        Ok(msg) if msg.seq == cursor + 1 => {
                            if sse
                                .send(Event::new(msg.event_type, Json(msg.payload)).id(msg.seq.to_string()))
                                .await
                                .is_err()
                            {
                                return Ok(());
                            }
                            cursor = msg.seq;
                        }
                        Ok(msg) if msg.seq > cursor + 1 => {
                            if !drain_missed_events(&mut cursor, &sse).await? {
                                return Ok(());
                            }
                        }
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            if !drain_missed_events(&mut cursor, &sse).await? {
                                return Ok(());
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => return Ok(()),
                    }
                }
                _ = poll.tick() => {
                    if AuthRegistry::global().is_revoked_local(&token_hash) {
                        return Ok(());
                    }
                    revoke_ticks = revoke_ticks.wrapping_add(1);
                    if revoke_ticks.is_multiple_of(5)
                        && matches!(is_token_revoked(&token_hash).await, Ok(true))
                    {
                        return Ok(());
                    }
                    if !drain_missed_events(&mut cursor, &sse).await? {
                        return Ok(());
                    }
                }
            }
        }
    })
    .without_end_event()
    .keep_alive(15.seconds()))
}
