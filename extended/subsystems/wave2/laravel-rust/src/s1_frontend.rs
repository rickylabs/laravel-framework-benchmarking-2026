use std::convert::Infallible;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use bytes::Bytes;
use futures_util::stream;
use laravel::axum::body::Body;
use laravel::axum::extract::Path;
use laravel::axum::http::{StatusCode, Uri, header};
use laravel::http::{Json, Response};
use minijinja::{Environment, context};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::errors::ApiError;

const APP_JS: &str = r#"(() => {
  const input = document.querySelector('[data-testid="filter-input"]');
  const countEl = document.querySelector('[data-testid="visible-count"]');
  const items = Array.from(document.querySelectorAll('[data-testid="chirp-item"]'));
  const liveFeed = document.querySelector('[data-testid="live-feed"]');

  const applyFilter = () => {
    if (!input || !countEl) return;
    const q = input.value.trim().toLowerCase();
    let visible = 0;
    for (const item of items) {
      const hay = item.dataset.search || item.textContent.toLowerCase();
      const show = q === '' || hay.includes(q);
      item.hidden = !show;
      if (show) visible += 1;
    }
    countEl.textContent = String(visible);
  };

  if (input) {
    input.addEventListener('input', applyFilter);
    applyFilter();
  }

  if (liveFeed && typeof EventSource !== 'undefined') {
    const es = new EventSource('/events');
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        const li = document.createElement('li');
        li.textContent = msg.author ? `${msg.text} — ${msg.author}` : String(msg.text || '');
        liveFeed.appendChild(li);
      } catch {}
    };
  }
})();
"#;

const APP_CSS: &str = r#":root {
  color-scheme: light;
  font-family: system-ui, -apple-system, sans-serif;
}
body { margin: 0; background: #f8fafc; color: #0f172a; line-height: 1.5; }
.container { max-width: 760px; margin: 0 auto; padding: 16px; }
.topbar { background: #0f172a; color: #ffffff; }
.topbar-inner { display: flex; justify-content: space-between; align-items: center; }
.brand { color: #ffffff; font-weight: 700; text-decoration: none; }
.badge { background: #1e293b; color: #f8fafc; padding: 4px 10px; border-radius: 999px; font-size: 0.9rem; }
h1 { font-size: 1.75rem; margin: 16px 0; }
h2 { font-size: 1.15rem; margin: 0 0 12px; }
.controls { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
label { font-weight: 600; color: #0f172a; }
input[type="search"] { padding: 10px 12px; border: 1px solid #475569; border-radius: 6px; font-size: 1rem; background: #ffffff; color: #0f172a; }
.panel { background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
.chirp-list, .live-feed { list-style: none; margin: 0; padding: 0; }
.chirp-item { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #e2e8f0; }
.chirp-item[hidden] { display: none; }
.chirp-text { color: #0369a1; font-weight: 600; text-decoration: none; }
.chirp-author { color: #334155; }
"#;

const INDEX_TMPL: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Enterprise Chirper server-rendered feed on Laravel Rust">
  <title>Enterprise Chirper — Laravel Rust SSR</title>
  <link rel="stylesheet" href="/assets/app.css">
  <script defer src="/assets/app.js"></script>
</head>
<body>
  <header class="topbar">
    <div class="container topbar-inner">
      <span class="brand">Chirper SSR (Laravel Rust)</span>
      <span class="badge">Visible: <strong data-testid="visible-count">{{ chirps|length }}</strong></span>
    </div>
  </header>
  <main class="container">
    <h1>Enterprise Chirper Timeline</h1>
    <section class="controls">
      <label for="filter-input">Filter chirps</label>
      <input id="filter-input" data-testid="filter-input" type="search" placeholder="Filter by text or author..." autocomplete="off">
    </section>
    <section class="panel">
      <h2>Live Events</h2>
      <ul data-testid="live-feed" class="live-feed" aria-live="polite"></ul>
    </section>
    <section class="panel">
      <h2>Seeded Timeline</h2>
      <ul data-testid="chirp-list" class="chirp-list">
        {% for c in chirps %}
        <li data-testid="chirp-item" class="chirp-item" data-search="{{ c.text|lower }} {{ c.author|lower }}">
          <a href="/chirps/{{ c.id }}" class="chirp-text">{{ c.text }}</a>
          <span class="chirp-author">{{ c.author }}</span>
        </li>
        {% endfor %}
      </ul>
    </section>
  </main>
</body>
</html>
"#;

const SHOW_TMPL: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Chirp detail page on Laravel Rust">
  <title>{{ chirp.text }} — Laravel Rust SSR</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <header class="topbar">
    <div class="container topbar-inner">
      <a href="/" class="brand">Chirper SSR (Laravel Rust)</a>
    </div>
  </header>
  <main class="container">
    <article class="panel">
      <h1>{{ chirp.text }}</h1>
      <p class="chirp-author">By {{ chirp.author }} (ID #{{ chirp.id }})</p>
      <p><a href="/">Back to timeline</a></p>
    </article>
  </main>
</body>
</html>
"#;

const STREAM_SHELL_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Laravel Rust chunked deferred HTML streaming">
  <title>Deferred Stream — Laravel Rust</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <main class="container">
    <section data-testid="stream-shell" class="panel">
      <h1>Deferred Activity Stream</h1>
      <p>Initial shell streamed immediately before async deferral.</p>
    </section>
"#;

#[derive(Clone, Serialize)]
struct SeedChirp {
    id: i64,
    text: String,
    author: String,
}

#[derive(Clone)]
struct SseItem {
    frame: Bytes,
}

struct S1State {
    chirps: Vec<SeedChirp>,
    env: Environment<'static>,
    seq: AtomicI64,
    tx: broadcast::Sender<SseItem>,
}

static STATE: OnceLock<S1State> = OnceLock::new();

fn state() -> &'static S1State {
    STATE.get_or_init(|| {
        let chirps = (1..=50_i64)
            .map(|id| SeedChirp {
                id,
                text: format!("Chirp {id}"),
                author: format!("author{}", 1 + ((id - 1) % 10)),
            })
            .collect();
        let mut env = Environment::new();
        env.add_template("index.html", INDEX_TMPL)
            .expect("valid index template");
        env.add_template("show.html", SHOW_TMPL)
            .expect("valid show template");
        let (tx, _) = broadcast::channel(1024);
        S1State {
            chirps,
            env,
            seq: AtomicI64::new(0),
            tx,
        }
    })
}

pub fn init() {
    let _ = state();
}

fn html_response(status: StatusCode, cache_control: &'static str, html: String) -> Result<Response, ApiError> {
    let http_res = laravel::axum::http::Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, cache_control)
        .body(Body::from(html))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

pub async fn index() -> Result<Response, ApiError> {
    let st = state();
    let tmpl = st.env.get_template("index.html").map_err(ApiError::internal)?;
    let rendered = tmpl
        .render(context!(chirps => &st.chirps))
        .map_err(ApiError::internal)?;
    html_response(StatusCode::OK, "no-cache", rendered)
}

pub async fn show(Path(raw_id): Path<String>) -> Result<Response, ApiError> {
    let st = state();
    let id = raw_id.parse::<i64>().ok().filter(|v| (1..=50).contains(v));
    let Some(id) = id else {
        return html_response(
            StatusCode::NOT_FOUND,
            "no-cache",
            "<!doctype html><html lang=\"en\"><body><main><h1>Chirp not found</h1></main></body></html>".to_owned(),
        );
    };
    let chirp = &st.chirps[(id - 1) as usize];
    let tmpl = st.env.get_template("show.html").map_err(ApiError::internal)?;
    let rendered = tmpl
        .render(context!(chirp => chirp))
        .map_err(ApiError::internal)?;
    html_response(StatusCode::OK, "no-cache", rendered)
}

pub async fn asset_js() -> Result<Response, ApiError> {
    let http_res = laravel::axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/javascript; charset=utf-8")
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .body(Body::from(APP_JS))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

pub async fn asset_css() -> Result<Response, ApiError> {
    let http_res = laravel::axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/css; charset=utf-8")
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .body(Body::from(APP_CSS))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

pub async fn stream(uri: Uri) -> Result<Response, ApiError> {
    let query_delay = uri.query().and_then(|q| {
        q.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            (k == "delayMs").then(|| v.parse::<u64>().ok()).flatten()
        })
    });
    let env_delay = std::env::var("DEFER_DELAY_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(150);
    let delay_ms = query_delay.unwrap_or(env_delay).min(10_000);

    let stream_out = stream::unfold((0_u8, delay_ms), |state| async move {
        match state.0 {
            0 => Some((
                Ok::<Bytes, Infallible>(Bytes::from_static(STREAM_SHELL_HTML.as_bytes())),
                (1_u8, state.1),
            )),
            1 => {
                if state.1 > 0 {
                    tokio::time::sleep(Duration::from_millis(state.1)).await;
                }
                let deferred = format!(
                    "<section data-testid=\"deferred-activity\" class=\"panel\"><h2>Recent Activity</h2><p>Resolved after {} ms.</p></section></main></body></html>",
                    state.1
                );
                Some((Ok::<Bytes, Infallible>(Bytes::from(deferred)), (2_u8, state.1)))
            }
            _ => None,
        }
    });

    let http_res = laravel::axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(stream_out))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

pub async fn events() -> Result<Response, ApiError> {
    let rx = state().tx.subscribe();
    let mut keepalive = tokio::time::interval(Duration::from_secs(15));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    keepalive.tick().await;

    let body_stream = stream::unfold((false, rx, keepalive), |mut st| async move {
        if !st.0 {
            st.0 = true;
            return Some((
                Ok::<Bytes, Infallible>(Bytes::from_static(b": connected\n\n")),
                st,
            ));
        }

        loop {
            tokio::select! {
                biased;
                msg = st.1.recv() => {
                    match msg {
                        Ok(item) => return Some((Ok::<Bytes, Infallible>(item.frame), st)),
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
                _ = st.2.tick() => {
                    return Some((
                        Ok::<Bytes, Infallible>(Bytes::from_static(b": keepalive\n\n")),
                        st,
                    ));
                }
            }
        }
    });

    let http_res = laravel::axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body_stream))
        .map_err(ApiError::internal)?;
    Ok(Response::from_http(http_res))
}

#[derive(Deserialize)]
struct PublishRequest {
    text: String,
    author: Option<String>,
}

#[derive(Serialize)]
pub struct PublishResponse {
    pub ok: bool,
    pub seq: i64,
}

pub async fn publish(body: Bytes) -> Result<Json<PublishResponse>, ApiError> {
    let req: PublishRequest = serde_json::from_slice(&body)?;
    let st = state();
    let seq = st.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let payload = serde_json::json!({
        "seq": seq,
        "text": req.text,
        "author": req.author.unwrap_or_else(|| "system".to_owned()),
    });
    let frame = Bytes::from(format!("id: {seq}\ndata: {payload}\n\n"));
    let _ = st.tx.send(SseItem { frame });
    Ok(Json(PublishResponse { ok: true, seq }))
}
