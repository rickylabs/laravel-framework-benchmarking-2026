use std::collections::HashSet;
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use futures_util::StreamExt;
use laravel::axum::http::{HeaderMap, header};
use laravel::db::{self, sqlx::{Postgres, Row}};
use laravel::redis;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{broadcast, watch};
use tracing::Instrument as _;
use tracing_opentelemetry::OpenTelemetrySpanExt as _;

use crate::config::enterprise::EnterpriseConfig;
use crate::errors::ApiError;

pub const REVOCATION_CHANNEL: &str = "chirper:auth:revoked";
pub const REVOKED_REDIS_SET: &str = "chirper:auth:revoked_set";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Reader,
    Writer,
    Admin,
}

impl Role {
    pub fn can_write(self) -> bool {
        matches!(self, Self::Writer | Self::Admin)
    }

    pub fn is_admin(self) -> bool {
        matches!(self, Self::Admin)
    }
}

#[derive(Debug, Clone)]
pub struct AuthPrincipal {
    pub principal: &'static str,
    pub role: Role,
    pub token_hash: String,
}

pub struct AuthRegistry {
    revoked: RwLock<HashSet<String>>,
    revoked_tx: broadcast::Sender<String>,
}

static AUTH_REGISTRY: OnceLock<AuthRegistry> = OnceLock::new();

impl AuthRegistry {
    pub fn global() -> &'static Self {
        AUTH_REGISTRY.get_or_init(|| {
            let (revoked_tx, _) = broadcast::channel(64);
            Self {
                revoked: RwLock::new(HashSet::new()),
                revoked_tx,
            }
        })
    }

    pub fn is_revoked_local(&self, token_hash: &str) -> bool {
        self.revoked
            .read()
            .expect("revoked lock")
            .contains(token_hash)
    }

    pub fn mark_revoked(&self, token_hash: &str) {
        let inserted = self
            .revoked
            .write()
            .expect("revoked lock")
            .insert(token_hash.to_owned());
        if inserted {
            let _ = self.revoked_tx.send(token_hash.to_owned());
        }
    }

    pub fn replace_all(&self, hashes: HashSet<String>) {
        let mut newly_added = Vec::new();
        {
            let mut guard = self.revoked.write().expect("revoked lock");
            for h in &hashes {
                if !guard.contains(h) {
                    newly_added.push(h.clone());
                }
            }
            guard.extend(hashes);
        }
        for h in newly_added {
            let _ = self.revoked_tx.send(h);
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.revoked_tx.subscribe()
    }
}

pub fn sha256_hex(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    hex::encode(digest)
}

fn ct_eq(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    bool::from(ha.ct_eq(&hb))
}

pub fn match_static_token(token: &str) -> Option<AuthPrincipal> {
    let cfg = EnterpriseConfig::global();
    if ct_eq(token, &cfg.reader_token) {
        return Some(AuthPrincipal {
            principal: "usr-reader",
            role: Role::Reader,
            token_hash: sha256_hex(token),
        });
    }
    if ct_eq(token, &cfg.writer_token) {
        return Some(AuthPrincipal {
            principal: "usr-writer-1",
            role: Role::Writer,
            token_hash: sha256_hex(token),
        });
    }
    if ct_eq(token, &cfg.writer2_token) {
        return Some(AuthPrincipal {
            principal: "usr-writer-2",
            role: Role::Writer,
            token_hash: sha256_hex(token),
        });
    }
    if ct_eq(token, &cfg.admin_token) {
        return Some(AuthPrincipal {
            principal: "usr-admin",
            role: Role::Admin,
            token_hash: sha256_hex(token),
        });
    }
    None
}

pub async fn is_token_revoked(token_hash: &str) -> Result<bool, ApiError> {
    if AuthRegistry::global().is_revoked_local(token_hash) {
        return Ok(true);
    }
    match redis::sismember(REVOKED_REDIS_SET, token_hash).await {
        Ok(true) => {
            AuthRegistry::global().mark_revoked(token_hash);
            return Ok(true);
        }
        Ok(false) => {}
        Err(err) => {
            tracing::warn!(error = %err, "redis revocation lookup failed; falling back to postgres");
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let exists: bool = pg
                .query("SELECT EXISTS(SELECT 1 FROM revoked_tokens WHERE token_hash = $1)")
                .bind(token_hash)
                .scalar()
                .await?
                .unwrap_or(false);
            if exists {
                AuthRegistry::global().mark_revoked(token_hash);
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn extract_bearer(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = raw.split_once(' ')?;
    let token = token.trim_start();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

pub async fn authenticate_headers(headers: &HeaderMap) -> Result<AuthPrincipal, ApiError> {
    let token = extract_bearer(headers)
        .ok_or_else(|| ApiError::Unauthorized("missing or malformed bearer token".to_owned()))?;
    let principal = match_static_token(token)
        .ok_or_else(|| ApiError::Unauthorized("invalid bearer token".to_owned()))?;
    if is_token_revoked(&principal.token_hash).await? {
        return Err(ApiError::Unauthorized("bearer token has been revoked".to_owned()));
    }
    Ok(principal)
}

pub async fn require_writer_headers(headers: &HeaderMap) -> Result<AuthPrincipal, ApiError> {
    let user = authenticate_headers(headers).await?;
    if !user.role.can_write() {
        return Err(ApiError::Forbidden("writer or admin role required".to_owned()));
    }
    Ok(user)
}

pub async fn require_admin_headers(headers: &HeaderMap) -> Result<AuthPrincipal, ApiError> {
    let user = authenticate_headers(headers).await?;
    if !user.role.is_admin() {
        return Err(ApiError::Forbidden("admin role required".to_owned()));
    }
    Ok(user)
}

pub async fn init_revocation_cache() -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let rows = pg
        .query("SELECT token_hash FROM revoked_tokens")
        .select()
        .await?;
    let mut hashes = HashSet::with_capacity(rows.len());
    for row in rows {
        let h: String = row.try_get("token_hash")?;
        if let Err(err) = redis::sadd(REVOKED_REDIS_SET, &h).await {
            tracing::warn!(error = %err, "failed to sync revoked token to redis on boot");
        }
        hashes.insert(h);
    }
    AuthRegistry::global().replace_all(hashes);
    Ok(())
}

pub async fn revoke_token(raw_token: &str) -> Result<(), ApiError> {
    let hash = sha256_hex(raw_token);
    let pg = db::default_connection()?.typed::<Postgres>()?;
    pg.query("INSERT INTO revoked_tokens (token_hash) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(&hash)
        .insert()
        .await?;

    AuthRegistry::global().mark_revoked(&hash);
    if let Err(err) = redis::sadd(REVOKED_REDIS_SET, &hash).await {
        tracing::warn!(error = %err, "redis sadd failed during revocation");
    }
    if let Ok(conn) = redis::default_connection()
        && let Err(err) = conn.publish(REVOCATION_CHANNEL, &hash).await
    {
        tracing::warn!(error = %err, "redis publish failed during revocation");
    }
    Ok(())
}

pub async fn run_revocation_subscriber(mut shutdown: watch::Receiver<bool>) {
    let mut poll = tokio::time::interval(Duration::from_millis(1000));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if *shutdown.borrow() {
            return;
        }

        let sub_res = match redis::default_connection() {
            Ok(conn) => conn.subscribe(REVOCATION_CHANNEL).await,
            Err(err) => Err(err),
        };

        match sub_res {
            Ok(mut sub) => loop {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    msg = sub.next() => {
                        match msg {
                            Some(m) => {
                                let hash = m.text().trim().to_owned();
                                if !hash.is_empty() {
                                    AuthRegistry::global().mark_revoked(&hash);
                                }
                            }
                            None => {
                                tracing::warn!("redis revocation subscription ended; reconnecting");
                                break;
                            }
                        }
                    }
                    _ = poll.tick() => {
                        sync_from_db().await;
                    }
                }
            },
            Err(err) => {
                tracing::warn!(error = %err, "failed to subscribe to redis revocation channel; polling DB");
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    _ = poll.tick() => {
                        sync_from_db().await;
                    }
                }
            }
        }
    }
}

async fn sync_from_db() {
    let poll_span = tracing::debug_span!(target: "laravel::untraced", "auth.revocation_poll");
    let _ = poll_span.set_parent(opentelemetry::Context::new().with_telemetry_suppressed());
    async {
        let Ok(conn) = db::default_connection() else {
            return;
        };
        let Ok(pg) = conn.typed::<Postgres>() else {
            return;
        };
        match pg.query("SELECT token_hash FROM revoked_tokens").select().await {
            Ok(rows) => {
                let mut set = HashSet::with_capacity(rows.len());
                for row in rows {
                    if let Ok(h) = row.try_get::<String, _>("token_hash") {
                        set.insert(h);
                    }
                }
                AuthRegistry::global().replace_all(set);
            }
            Err(err) => {
                tracing::warn!(error = %err, "revoked_tokens poll failed");
            }
        }
    }
    .instrument(poll_span)
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_default_tokens_to_roles_and_principals() {
        let r = match_static_token("tok-reader").unwrap();
        assert_eq!(r.principal, "usr-reader");
        assert_eq!(r.role, Role::Reader);
        assert!(!r.role.can_write());

        let w1 = match_static_token("tok-writer").unwrap();
        assert_eq!(w1.principal, "usr-writer-1");
        assert_eq!(w1.role, Role::Writer);
        assert!(w1.role.can_write());
        assert!(!w1.role.is_admin());

        let w2 = match_static_token("tok-writer-2").unwrap();
        assert_eq!(w2.principal, "usr-writer-2");

        let adm = match_static_token("tok-admin").unwrap();
        assert_eq!(adm.principal, "usr-admin");
        assert!(adm.role.is_admin());

        assert!(match_static_token("wrong-token").is_none());
    }
}
