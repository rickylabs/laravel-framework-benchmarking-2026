use std::fmt::Write as _;

use bytes::Bytes;
use laravel::axum::extract::Path;
use laravel::axum::http::{StatusCode, Uri};
use laravel::db::{self, sqlx::{AssertSqlSafe, MySql, Postgres, Row}};
use laravel::http::{IntoResponse, Json, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::errors::ApiError;

#[derive(Clone, Copy, PartialEq, Eq)]
enum DbEngine {
    Postgres,
    Mysql,
}

fn engine() -> DbEngine {
    let raw = std::env::var("DB_ENGINE").unwrap_or_default();
    if raw.eq_ignore_ascii_case("mysql")
        || std::env::var("DATABASE_URL")
            .ok()
            .is_some_and(|u| u.starts_with("mysql://"))
    {
        DbEngine::Mysql
    } else {
        DbEngine::Postgres
    }
}

#[derive(Serialize)]
pub struct S9Author {
    pub id: i64,
    pub username: String,
}

#[derive(Serialize)]
pub struct S9Chirp {
    pub id: i64,
    pub text: String,
    pub author_id: i64,
    pub attributes: Value,
    pub counter: i32,
    pub created_at: String,
    pub author: S9Author,
}

fn seed_attributes(i: i64) -> Value {
    let categories = ["tech", "news", "ops", "bench"];
    let idx = (i - 1) as usize;
    json!({
        "category": categories[idx % 4],
        "priority": 1 + ((i - 1) % 5),
        "verified": i % 2 == 0,
        "region": if i % 3 == 0 { "eu" } else { "us" },
    })
}

fn decode_row<R: Row>(row: &R) -> Result<S9Chirp, ApiError>
where
    for<'r> &'r str: laravel::db::sqlx::ColumnIndex<R>,
    for<'r> i64: laravel::db::sqlx::Decode<'r, R::Database> + laravel::db::sqlx::Type<R::Database>,
    for<'r> i32: laravel::db::sqlx::Decode<'r, R::Database> + laravel::db::sqlx::Type<R::Database>,
    for<'r> String: laravel::db::sqlx::Decode<'r, R::Database> + laravel::db::sqlx::Type<R::Database>,
{
    let author_id: i64 = row.try_get("author_id").map_err(ApiError::internal)?;
    let attr_raw: String = row.try_get("attributes_raw").map_err(ApiError::internal)?;
    let attributes: Value = serde_json::from_str(&attr_raw).unwrap_or(Value::Null);
    Ok(S9Chirp {
        id: row.try_get("id").map_err(ApiError::internal)?,
        text: row.try_get("text").map_err(ApiError::internal)?,
        author_id,
        attributes,
        counter: row.try_get("counter").map_err(ApiError::internal)?,
        created_at: row.try_get("created_at").map_err(ApiError::internal)?,
        author: S9Author {
            id: author_id,
            username: row.try_get("username").map_err(ApiError::internal)?,
        },
    })
}

pub async fn migrate() -> laravel::Result<()> {
    match engine() {
        DbEngine::Postgres => migrate_pg().await,
        DbEngine::Mysql => migrate_mysql().await,
    }
}

async fn migrate_pg() -> laravel::Result<()> {
    let pg = db::default_connection()?.typed::<Postgres>()?;
    let mut tx = pg.begin().await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS authors (
            id BIGINT PRIMARY KEY,
            username TEXT NOT NULL
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS chirps (
            id BIGSERIAL PRIMARY KEY,
            text TEXT NOT NULL,
            author_id BIGINT NOT NULL REFERENCES authors(id),
            attributes JSONB NOT NULL,
            counter INT NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE INDEX IF NOT EXISTS idx_chirps_author
         ON chirps (author_id)",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE INDEX IF NOT EXISTS idx_chirps_attributes_gin
         ON chirps USING GIN (attributes)",
    )
    .statement()
    .await?;

    for id in 1..=10_i64 {
        tx.query(
            "INSERT INTO authors (id, username)
             VALUES ($1, $2)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(id)
        .bind(format!("author{id}"))
        .insert()
        .await?;
    }

    for chunk_start in [1_i64, 501_i64] {
        let mut sql = String::from(
            "INSERT INTO chirps (id, text, author_id, attributes, counter) VALUES ",
        );
        for offset in 0..500_i64 {
            if offset > 0 {
                sql.push(',');
            }
            let p = (offset * 4) + 1;
            let _ = write!(sql, "(${}, ${}, ${}, ${}::jsonb, 0)", p, p + 1, p + 2, p + 3);
        }
        sql.push_str(" ON CONFLICT (id) DO NOTHING");

        let mut q = tx.query(AssertSqlSafe(sql));
        for offset in 0..500_i64 {
            let i = chunk_start + offset;
            let author_id = 1 + ((i - 1) % 10);
            let attrs = serde_json::to_string(&seed_attributes(i))?;
            q = q.bind(i).bind(format!("Chirp {i}")).bind(author_id).bind(attrs);
        }
        q.insert().await?;
    }

    tx.query(
        "SELECT setval(
            pg_get_serial_sequence('chirps', 'id'),
            GREATEST(COALESCE((SELECT MAX(id) FROM chirps), 1000), 1000),
            true
        )",
    )
    .scalar::<i64>()
    .await?;

    tx.commit().await?;
    Ok(())
}

async fn migrate_mysql() -> laravel::Result<()> {
    let mysql = db::default_connection()?.typed::<MySql>()?;
    let mut tx = mysql.begin().await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS authors (
            id BIGINT PRIMARY KEY,
            username VARCHAR(64) NOT NULL
        ) ENGINE=InnoDB",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE TABLE IF NOT EXISTS chirps (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            text VARCHAR(512) NOT NULL,
            author_id BIGINT NOT NULL,
            attributes JSON NOT NULL,
            counter INT NOT NULL DEFAULT 0,
            created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
            INDEX idx_chirps_author (author_id),
            CONSTRAINT fk_s9_chirps_author FOREIGN KEY (author_id) REFERENCES authors(id)
        ) ENGINE=InnoDB",
    )
    .statement()
    .await?;

    for id in 1..=10_i64 {
        tx.query(
            "INSERT IGNORE INTO authors (id, username) VALUES (?, ?)",
        )
        .bind(id)
        .bind(format!("author{id}"))
        .insert()
        .await?;
    }

    for chunk_start in [1_i64, 501_i64] {
        let mut sql = String::from(
            "INSERT IGNORE INTO chirps (id, text, author_id, attributes, counter) VALUES ",
        );
        for offset in 0..500_i64 {
            if offset > 0 {
                sql.push(',');
            }
            sql.push_str("(?, ?, ?, ?, 0)");
        }
        let mut q = tx.query(AssertSqlSafe(sql));
        for offset in 0..500_i64 {
            let i = chunk_start + offset;
            let author_id = 1 + ((i - 1) % 10);
            let attrs = serde_json::to_string(&seed_attributes(i))?;
            q = q.bind(i).bind(format!("Chirp {i}")).bind(author_id).bind(attrs);
        }
        q.insert().await?;
    }

    tx.commit().await?;

    let max_id = mysql
        .query("SELECT CAST(COALESCE(MAX(id), 1000) AS SIGNED) FROM chirps")
        .scalar::<i64>()
        .await?
        .unwrap_or(1000);
    let next_auto = max_id.max(1000) + 1;
    mysql
        .query(AssertSqlSafe(format!("ALTER TABLE chirps AUTO_INCREMENT = {next_auto}")))
        .statement()
        .await?;

    Ok(())
}

fn query_param(uri: &Uri, key: &str) -> Option<String> {
    let q = uri.query()?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
            && !v.is_empty()
        {
            return Some(v.to_owned());
        }
    }
    None
}

pub async fn pk(Path(raw_id): Path<String>) -> Result<Json<S9Chirp>, ApiError> {
    let id = raw_id
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;

    let dto = match engine() {
        DbEngine::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let row = pg
                .query(
                    "SELECT c.id, c.text, c.author_id, c.attributes::text AS attributes_raw,
                            c.counter,
                            to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                            a.username
                     FROM chirps c
                     JOIN authors a ON a.id = c.author_id
                     WHERE c.id = $1",
                )
                .bind(id)
                .select_one()
                .await?
                .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;
            decode_row(&row)?
        }
        DbEngine::Mysql => {
            let mysql = db::default_connection()?.typed::<MySql>()?;
            let row = mysql
                .query(
                    "SELECT c.id, c.text, c.author_id, CAST(c.attributes AS CHAR) AS attributes_raw,
                            c.counter,
                            CAST(CONCAT(DATE_FORMAT(c.created_at, '%Y-%m-%dT%H:%i:%s.'), LPAD(FLOOR(MICROSECOND(c.created_at) / 1000), 3, '0'), 'Z') AS CHAR) AS created_at,
                            a.username
                     FROM chirps c
                     JOIN authors a ON a.id = c.author_id
                     WHERE c.id = ?",
                )
                .bind(id)
                .select_one()
                .await?
                .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;
            decode_row(&row)?
        }
    };

    Ok(Json(dto))
}

#[derive(Serialize)]
pub struct PageResponse {
    items: Vec<S9Chirp>,
    count: i64,
    page: i64,
}

pub async fn page(uri: Uri) -> Result<Json<PageResponse>, ApiError> {
    let page = query_param(&uri, "page")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| *v >= 1)
        .unwrap_or(1);
    let offset = (page - 1) * 50;

    let (count, items) = match engine() {
        DbEngine::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let count = pg
                .query("SELECT COUNT(*)::bigint FROM chirps")
                .scalar::<i64>()
                .await?
                .unwrap_or(0);
            let rows = pg
                .query(
                    "SELECT c.id, c.text, c.author_id, c.attributes::text AS attributes_raw,
                            c.counter,
                            to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                            a.username
                     FROM chirps c
                     JOIN authors a ON a.id = c.author_id
                     ORDER BY c.id DESC
                     LIMIT 50 OFFSET $1",
                )
                .bind(offset)
                .select()
                .await?;
            let items = rows.iter().map(decode_row).collect::<Result<Vec<_>, _>>()?;
            (count, items)
        }
        DbEngine::Mysql => {
            let mysql = db::default_connection()?.typed::<MySql>()?;
            let count = mysql
                .query("SELECT CAST(COUNT(*) AS SIGNED) FROM chirps")
                .scalar::<i64>()
                .await?
                .unwrap_or(0);
            let rows = mysql
                .query(
                    "SELECT c.id, c.text, c.author_id, CAST(c.attributes AS CHAR) AS attributes_raw,
                            c.counter,
                            CAST(CONCAT(DATE_FORMAT(c.created_at, '%Y-%m-%dT%H:%i:%s.'), LPAD(FLOOR(MICROSECOND(c.created_at) / 1000), 3, '0'), 'Z') AS CHAR) AS created_at,
                            a.username
                     FROM chirps c
                     JOIN authors a ON a.id = c.author_id
                     ORDER BY c.id DESC
                     LIMIT 50 OFFSET ?",
                )
                .bind(offset)
                .select()
                .await?;
            let items = rows.iter().map(decode_row).collect::<Result<Vec<_>, _>>()?;
            (count, items)
        }
    };

    Ok(Json(PageResponse { items, count, page }))
}

#[derive(Debug, Default, Deserialize)]
struct BulkRequest {
    count: Option<usize>,
}

#[derive(Serialize)]
struct BulkResponse {
    inserted: usize,
}

pub async fn bulk(body: Bytes) -> Result<Response, ApiError> {
    let req: BulkRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        BulkRequest::default()
    } else {
        serde_json::from_slice(&body)?
    };
    let count = req.count.unwrap_or(100).clamp(1, 5000);

    match engine() {
        DbEngine::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let mut tx = pg.begin().await?;
            let mut done = 0_usize;
            while done < count {
                let batch = (count - done).min(500);
                let mut sql = String::from(
                    "INSERT INTO chirps (text, author_id, attributes, counter) VALUES ",
                );
                for idx in 0..batch {
                    if idx > 0 {
                        sql.push(',');
                    }
                    let p = idx * 3 + 1;
                    let _ = write!(sql, "(${}, ${}, ${}::jsonb, 0)", p, p + 1, p + 2);
                }
                let mut q = tx.query(AssertSqlSafe(sql));
                for idx in 0..batch {
                    let n = (done + idx + 1) as i64;
                    let author_id = 1 + ((n - 1) % 10);
                    let attrs = serde_json::to_string(&seed_attributes(n))?;
                    q = q.bind(format!("Bulk chirp {n}")).bind(author_id).bind(attrs);
                }
                q.insert().await?;
                done += batch;
            }
            tx.commit().await?;
        }
        DbEngine::Mysql => {
            let mysql = db::default_connection()?.typed::<MySql>()?;
            let mut tx = mysql.begin().await?;
            let mut done = 0_usize;
            while done < count {
                let batch = (count - done).min(500);
                let mut sql = String::from(
                    "INSERT INTO chirps (text, author_id, attributes, counter) VALUES ",
                );
                for idx in 0..batch {
                    if idx > 0 {
                        sql.push(',');
                    }
                    sql.push_str("(?, ?, ?, 0)");
                }
                let mut q = tx.query(AssertSqlSafe(sql));
                for idx in 0..batch {
                    let n = (done + idx + 1) as i64;
                    let author_id = 1 + ((n - 1) % 10);
                    let attrs = serde_json::to_string(&seed_attributes(n))?;
                    q = q.bind(format!("Bulk chirp {n}")).bind(author_id).bind(attrs);
                }
                q.insert().await?;
                done += batch;
            }
            tx.commit().await?;
        }
    }

    Ok((StatusCode::CREATED, Json(BulkResponse { inserted: count })).into_response())
}

#[derive(Serialize)]
pub struct JsonbResponse {
    items: Vec<S9Chirp>,
    count: usize,
}

pub async fn jsonb(uri: Uri) -> Result<Json<JsonbResponse>, ApiError> {
    let category = query_param(&uri, "category").unwrap_or_else(|| "tech".to_owned());
    let min_priority = query_param(&uri, "minPriority")
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(1);

    let items = match engine() {
        DbEngine::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let rows = pg
                .query(
                    "SELECT c.id, c.text, c.author_id, c.attributes::text AS attributes_raw,
                            c.counter,
                            to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                            a.username
                     FROM chirps c
                     JOIN authors a ON a.id = c.author_id
                     WHERE c.attributes->>'category' = $1
                       AND (c.attributes->>'priority')::int >= $2
                     ORDER BY c.id DESC
                     LIMIT 25",
                )
                .bind(&category)
                .bind(min_priority)
                .select()
                .await?;
            rows.iter().map(decode_row).collect::<Result<Vec<_>, _>>()?
        }
        DbEngine::Mysql => {
            let mysql = db::default_connection()?.typed::<MySql>()?;
            let rows = mysql
                .query(
                    "SELECT c.id, c.text, c.author_id, CAST(c.attributes AS CHAR) AS attributes_raw,
                            c.counter,
                            CAST(CONCAT(DATE_FORMAT(c.created_at, '%Y-%m-%dT%H:%i:%s.'), LPAD(FLOOR(MICROSECOND(c.created_at) / 1000), 3, '0'), 'Z') AS CHAR) AS created_at,
                            a.username
                     FROM chirps c
                     JOIN authors a ON a.id = c.author_id
                     WHERE JSON_UNQUOTE(JSON_EXTRACT(c.attributes, '$.category')) = ?
                       AND CAST(JSON_UNQUOTE(JSON_EXTRACT(c.attributes, '$.priority')) AS SIGNED) >= ?
                     ORDER BY c.id DESC
                     LIMIT 25",
                )
                .bind(&category)
                .bind(min_priority)
                .select()
                .await?;
            rows.iter().map(decode_row).collect::<Result<Vec<_>, _>>()?
        }
    };

    let count = items.len();
    Ok(Json(JsonbResponse { items, count }))
}

#[derive(Serialize)]
pub struct LockResponse {
    id: i64,
    counter: i32,
}

pub async fn lock(Path(raw_id): Path<String>) -> Result<Json<LockResponse>, ApiError> {
    let id = raw_id
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;

    let next_counter = match engine() {
        DbEngine::Postgres => {
            let pg = db::default_connection()?.typed::<Postgres>()?;
            let mut tx = pg.begin().await?;
            let row = tx
                .query(
                    "SELECT counter
                     FROM chirps
                     WHERE id = $1
                     FOR UPDATE",
                )
                .bind(id)
                .select_one()
                .await?
                .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;
            let current: i32 = row.try_get("counter")?;
            let next = current + 1;
            tx.query(
                "UPDATE chirps
                 SET counter = $1
                 WHERE id = $2",
            )
            .bind(next)
            .bind(id)
            .update()
            .await?;
            tx.commit().await?;
            next
        }
        DbEngine::Mysql => {
            let mysql = db::default_connection()?.typed::<MySql>()?;
            let mut tx = mysql.begin().await?;
            let row = tx
                .query(
                    "SELECT counter
                     FROM chirps
                     WHERE id = ?
                     FOR UPDATE",
                )
                .bind(id)
                .select_one()
                .await?
                .ok_or_else(|| ApiError::NotFound("chirp not found".to_owned()))?;
            let current: i32 = row.try_get("counter")?;
            let next = current + 1;
            tx.query(
                "UPDATE chirps
                 SET counter = ?
                 WHERE id = ?",
            )
            .bind(next)
            .bind(id)
            .update()
            .await?;
            tx.commit().await?;
            next
        }
    };

    Ok(Json(LockResponse {
        id,
        counter: next_counter,
    }))
}
