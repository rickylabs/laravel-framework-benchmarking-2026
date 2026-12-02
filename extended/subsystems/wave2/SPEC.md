# Phase F Wave F2 Frozen Subsystem Specification (`S1`, `S2`, `S8`)

This specification defines the frozen HTTP, CLI, browser DOM, environment, and
sidecar contracts for **Phase F Wave F2** (`extended/subsystems/wave2/`),
matching `extended/subsystems/ROADMAP.md`.

All implementations MUST run against
`DOCKER_HOST=tcp://framework-bench-dind:2375` with zero host bind mounts. The
Wave F2 harness (`extended/subsystems/wave2/harness/run-wave2.ts`) pins app
containers to
`--cpus=1.0 --cpuset-cpus=2 --memory=4g --memory-swap=4g --ulimit nofile=65536:65536`,
sidecars/DBs to
`--cpus=4.0 --cpuset-cpus=4,5,12,13 --memory=4g --memory-swap=4g`, and the
headless Chromium / Lighthouse runner container to
`--cpus=2.0 --cpuset-cpus=3,11 --memory=2g --memory-swap=2g`.

---

## Packaging & Manifest Contract

Every Wave F2 app directory MAY provide a `wave2-manifest.json` (aligned with
`extended/subsystems/wave2/harness/stacks.json`) declaring image build paths,
optional `sidecars`, optional `migrateCmd`, and track overrides:

- Multi-track single-image repositories select the active track via
  `WAVE2_TRACK=s1|s2|s8` (and optional migration setup via
  `WAVE2_COMMAND=migrate`
  - `migrateCmd`), OR via dedicated `Dockerfile`s per track directory.
- Every HTTP server listens on **`0.0.0.0:${PORT}`** (`PORT=8000` default).
- Every HTTP server exposes unauthenticated **`GET /up` -> HTTP `200` JSON
  `{ "ok": true }`**.

---

## Track `S1`: Frontend SSR, Hydration, Deferred Streaming & Lighthouse

Benchmarks full-stack server-side rendering, client hydration, progressive
streaming HTML, real-time SSE DOM updates, Lighthouse audits (cold & warm), and
client JS footprint across `netscript`, `nextjs`, `rails`, `dotnet-blazor`, and
`laravel-rust`:

- **Seeded Dataset (`50` chirps, `10` authors):**
  - Deterministic in-memory (or DB-backed) dataset of `50` chirps (`id: 1..50`,
    `text: "Chirp 1"`..`"Chirp 50"`, `author: "author1"`..`"author10"` mapped by
    `authorIndex = 1 + ((id - 1) % 10)`).
- **Env Contract:**
  - `PORT=8000`
  - `DEFER_DELAY_MS`: async delay in ms before flushing the deferred partial on
    `GET /stream` (default `150`)
- **Required Endpoints & DOM Selectors (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `GET /` -> `200` `text/html; charset=utf-8` (`Cache-Control: no-cache`)
     - Server-rendered HTML5 document containing `<html lang="en">`,
       `<meta charset="utf-8">`, `<meta name="viewport" ...>`, non-empty
       `<title>`, `<meta name="description" content="...">`, semantic
       `<header>`, `<main>`, and a single non-empty `<h1>`.
     - Accessible contrast ratio `>= 4.5:1` for body text, controls, and labels
       (`<label for="...">` or `aria-label` on form controls) so Lighthouse
       Accessibility audit validates cleanly.
     - Renders all `50` chirps inside `[data-testid="chirp-list"]` where each
       row `[data-testid="chirp-item"]` displays its chirp `text` and `author`.
     - **Interactive Client Filter Control (must hydrate client-side cleanly):**
       - Input `[data-testid="filter-input"]`: typing/clearing performs live
         client-side case-insensitive substring filtering across chirp `text`
         and `author` without full-page navigation.
       - Counter `[data-testid="visible-count"]`: displays the integer count of
         currently visible chirps (`50` on initial load, updating immediately on
         filter input, e.g. typing `"author1"` reduces count `< 50` and clearing
         returns `50`).
     - **Live SSE Feed Indicator:**
       - Element `[data-testid="live-feed"]`: once hydrated on the client, opens
         `EventSource("/events")` and appends each received event's text inside
         `[data-testid="live-feed"]`.
     - Static client JS/CSS assets SHOULD carry long-lived cache headers (e.g.
       `Cache-Control: public, max-age=3600`) so warm Lighthouse runs exercise
       browser asset caching cleanly.
  3. `GET /chirps/:id` -> `200` `text/html; charset=utf-8`
     - Dynamic SSR HTML detail page rendering `<main>`, `<h1>`, chirp `text`,
       and `author` for valid `id` (`1..50`). Missing/unknown `id` (e.g.
       `999999`) MUST return HTTP **`404`**.
  4. `GET /stream` -> `200` `text/html; charset=utf-8` (chunked streaming)
     - Immediately flushes the initial HTML shell containing
       `[data-testid="stream-shell"]` and `<h1>` **before** awaiting `delayMs`
       (`?delayMs=<ms>` or `DEFER_DELAY_MS`, default `150`), then flushes the
       deferred recent-activity partial containing
       `[data-testid="deferred-activity"]` and closes the stream.
     - Must NOT buffer the full HTML body prior to sending chunk 1 (`ttfcMs`
       must be well below `completeMs`).
  5. `GET /events` -> `200` `text/event-stream`
     - Flushes headers (`Content-Type: text/event-stream`,
       `Cache-Control: no-cache`) and `: connected\n\n` immediately on connect.
     - Emits published messages in strict SSE framing:
       ```text
       id: <seq>
       data: {"seq":<seq>,"text":<text>,"author":<author>}
       ```
       terminated by `\n\n`.
  6. `POST /publish` -> `200` JSON
     - Request JSON: `{ "text": string, "author"?: string }`.
     - Assigns monotonic `seq >= 1`, broadcasts to all active `/events`
       subscribers immediately, and returns `{ "ok": true, "seq": number }`.

---

## Track `S2`: Typed Service Consumers & BFF Composition

Compares zero-hop `in-process` BFF composition against `http` loopback BFF
composition, query caching & invalidation, and W3C `traceparent` +
`Authorization` forwarding across `netscript` (`in-process` & `http`), `encore`,
`nestjs`, and `laravel-rust`:

- **Env Contract:**
  - `PORT=8000`
  - `BFF_MODE`: `in-process` | `http`
  - `READER_TOKEN`: bearer token (default `tok-reader`)
  - `WRITER_TOKEN`: bearer token (default `tok-writer`)
  - `ADMIN_TOKEN`: bearer token (default `tok-admin`)
- **Required Internal Service Endpoints (invoked over HTTP loopback when
  `BFF_MODE=http`, or direct typed handlers / `@netscript/sdk/in-process` when
  `BFF_MODE=in-process`):**
  1. `GET /internal/feed?authorId=1` -> returns `20` deterministic chirps for
     `authorId` (`1..10`)
  2. `GET /internal/authors/:id/stats` -> returns
     `{ "authorId": number, "username": string, "chirpCount": number, "followersCount": number, "likesTotal": number }`
  3. `GET /internal/notifications/unread?authorId=1` -> returns
     `{ "authorId": number, "unreadCount": number }`
  - Both BFF and internal handlers MUST validate `Authorization: Bearer <tok>`
    (`401` `{ "code": "UNAUTHORIZED" }` on missing/invalid token) and preserve
    incoming **`Authorization`** and W3C **`traceparent`** headers across all 3
    downstream calls.
- **Required Public BFF Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `GET /bff/dashboard?authorId=1` (supports `?bypassCache=1`)
     - Missing/invalid bearer token -> `401` `{ "code": "UNAUTHORIZED" }`.
     - Invalid `authorId` (`< 1` or `> 10` or non-integer) -> `400`/`422`
       `{ "code": "VALIDATION_ERROR", "message": string }`.
     - Unless `bypassCache=1` (or `Cache-Control: no-cache`), consults shared
       query cache keyed by `authorId`:
       - Hit: sets response header **`X-Cache: HIT`**, increments `cacheHits`,
         executes `0` internal hops.
       - Miss: sets response header **`X-Cache: MISS`**, executes all **3**
         internal calls (`feed` + `author stats` + `notifications`, incrementing
         `cacheMisses` and `internalHops += 3`), caches response.
     - With `bypassCache=1`: sets header **`X-Cache: BYPASS`** (or `MISS`),
       executes all **3** internal calls (`internalHops += 3`) without reading
       or overwriting cached hit counters, allowing apples-to-apples uncached
       3-hop `in-process` vs `http` latency/throughput benchmarking.
     - Response `200` JSON:
       ```json
       {
         "authorId": 1,
         "mode": "in-process",
         "cache": "MISS",
         "authorStats": {
           "authorId": 1,
           "username": "author1",
           "chirpCount": 20,
           "followersCount": 120,
           "likesTotal": 540
         },
         "feed": [{ "id": 1, "text": "...", "authorId": 1 }],
         "unreadCount": 4,
         "traceparent": "00-...",
         "hops": [
           { "service": "feed", "traceId": "<32hex>", "authorized": true },
           {
             "service": "author-stats",
             "traceId": "<32hex>",
             "authorized": true
           },
           {
             "service": "notifications",
             "traceId": "<32hex>",
             "authorized": true
           }
         ]
       }
       ```
  3. `POST /bff/invalidate`
     - Request JSON: `{ "authorId": number }` (requires valid bearer token).
     - Evicts cached dashboard entry for `authorId`.
     - Response `200` JSON `{ "invalidated": true, "authorId": number }`.
  4. `GET /stats`
     - Response `200` JSON:
       `{ "mode": string, "cacheHits": number, "cacheMisses": number, "internalHops": number }`.

---

## Track `S8`: Auth & Security Seams

Measures bearer token cryptographic AuthN (`HS256` JWT + seeded tokens), RBAC
`401`/`403` enforcement without pool starvation, and active SSE revocation
within `<= 2.0s` across `netscript`, `encore`, `nestjs`, and `laravel-rust`:

- **Env Contract:**
  - `PORT=8000`
  - `READER_TOKEN` (default `tok-reader`, role `reader`, sub `usr-reader`)
  - `WRITER_TOKEN` (default `tok-writer`, role `writer`, sub `usr-writer`)
  - `ADMIN_TOKEN` (default `tok-admin`, role `admin`, sub `usr-admin`)
  - `AUTH_SECRET` (default `wave2-s8-benchmark-secret`, used for `HS256` JWT
    signing & verification)
- **Token Policy:**
  - Accepts configured static tokens (`READER_TOKEN`, `WRITER_TOKEN`,
    `ADMIN_TOKEN`) AND `HS256` JWT bearer tokens issued by `POST /auth/issue`
    signed with `AUTH_SECRET`.
  - Missing, malformed, invalid-signature, or revoked tokens MUST receive HTTP
    **`401`** `{ "code": "UNAUTHORIZED" }` (`rejected401++`).
  - Valid token lacking required role MUST receive HTTP **`403`**
    `{ "code": "FORBIDDEN" }` (`rejected403++`).
- **Required Endpoints (`:8000`):**
  1. `GET /up` -> `200` `{ "ok": true }`
  2. `GET /public/ping` -> `200` `{ "ok": true }` (unauthenticated HTTP latency
     baseline)
  3. `POST /auth/issue`
     - Request JSON: `{ "sub": string, "role": "reader" | "writer" | "admin" }`
     - Signs and returns an `HS256` JWT bearer token using `AUTH_SECRET`: `200`
       JSON `{ "token": string, "sub": string, "role": string }`.
  4. `GET /protected/chirps`
     - Requires valid non-revoked bearer token (`reader`, `writer`, or `admin`).
     - Response `200` JSON:
       `{ "principal": string, "role": string, "items": [{ "id": 1, "text": "Chirp 1" }] }`.
  5. `GET /protected/admin`
     - Requires role **`admin`** (`reader` and `writer` -> `403 FORBIDDEN`).
     - Response `200` JSON:
       `{ "principal": string, "role": "admin", "ok": true }`.
  6. `GET /protected/stream`
     - Authenticated SSE endpoint (`Authorization: Bearer <tok>` or
       `?token=<tok>`; any non-revoked valid role allowed).
     - Flushes headers + `: connected\n\n` immediately on subscribe.
     - Emits events published to `/protected/publish` as:
       `id: <seq>\ndata: {"seq":<seq>,"text":<text>}\n\n`.
  7. `POST /protected/publish`
     - Requires role **`writer` or `admin`** (`reader` -> `403 FORBIDDEN`).
     - Request JSON: `{ "text": string }`.
     - Response `200` JSON `{ "ok": true, "seq": number }`.
  8. `POST /auth/revoke`
     - Request JSON: `{ "token": string }`.
     - Revokes `token` globally, closes all active `/protected/stream`
       connections authenticated with `token` within **`<= 2.0s`**, and rejects
       all future `/protected/*` requests using `token` with `401`.
     - Response `200` JSON `{ "revoked": true }`.
  9. `GET /stats`
     - Response `200` JSON:
       `{ "authorizedRequests": number, "rejected401": number, "rejected403": number, "activeStreams": number, "revokedCount": number }`.
