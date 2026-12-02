# Enterprise Chirper Mini-Spec (3-Lane Paired AI Build-Cost Benchmark)

Build a persistent, authenticated, rate-limited JSON HTTP service implementing the contract below.
Your implementation will be graded automatically after you finish by a black-box HTTP conformance
suite (which you cannot see), including a full process restart persistence check.

Use the framework's idiomatic primitives for routing, validation, authentication, rate limiting,
OpenAPI generation, and durable persistence. Do not write toy workarounds that bypass the
framework's error or routing layers.

---

## Runtime & CLI Contract

- Listen on `0.0.0.0` and `PORT` (env var, e.g., `PORT=8091`).
- Use `DATA_DIR` (env var, defaulting to `./data`) for durable persistence so state survives a full
  process stop and fresh start with the same `DATA_DIR` and `PORT`.
- Token secret: read `CHIRPER_API_TOKEN` from environment (default `"bench-secret-token"`).

## Seed Data (Idempotent on Startup)

Ensure on boot (only if the store is empty) that:
- Authors `1` (`username: "author1"`) and `2` (`username: "author2"`) exist.
- Chirps `1..55` exist (`text: "Chirp 1"` .. `"Chirp 55"`, alternating `author_id` 1 and 2, valid ISO-8601 `created_at` / `updated_at`).

## HTTP Endpoints

### 1. Health Check
- `GET /up` -> HTTP `200` (unauthenticated).

### 2. Paginated Feed
- `GET /api/v1/chirps?page=<N>` (default `page = 1`, page size = `50`, ordered `id DESC`).
- Returns HTTP `200` JSON:
  ```json
  {
    "count": 55,
    "next": "/api/v1/chirps?page=2",
    "previous": null,
    "results": [
      {
        "id": 55,
        "text": "Chirp 55",
        "author_id": 1,
        "created_at": "2026-01-01T00:00:00.000Z",
        "updated_at": "2026-01-01T00:00:00.000Z",
        "author": { "id": 1, "username": "author1" }
      }
    ]
  }
  ```
- `page < 1` or non-integer -> HTTP `400` or `422`.
- `page > totalPages` -> HTTP `404`.

### 3. Chirp Detail
- `GET /api/v1/chirps/:id` -> HTTP `200` JSON matching one item above (with nested `author`).
- Unknown or invalid `:id` -> HTTP `404` JSON with an error `code` or `error` field.

### 4. Authenticated, Validated, Rate-Limited Create
- `POST /api/v1/chirps` with JSON body `{ "text": string, "authorId"?: number }`:
  - **Auth:** Requires `Authorization: Bearer <CHIRPER_API_TOKEN>`. Missing or invalid token MUST return HTTP `401`.
  - **Validation:** `text` (trimmed) must be 1..280 characters; `authorId` defaults to `1` and must reference an existing author (`1` or `2`). Invalid `text` returns HTTP `422` (or `400`) JSON with `{ "code": "VALIDATION_ERROR" }` (or standard framework error code).
  - **Rate Limit:** Maximum `5` `POST /api/v1/chirps` requests per `60` seconds per bearer token. The 6th request within the window MUST return HTTP `429` AND include a non-empty `Retry-After` HTTP header (`>= 1`).
  - **Success:** Returns HTTP `201` (or `200`) JSON with the created chirp (`{ id, text, author_id, created_at, updated_at, author: { id, username } }`).
  - Created chirps MUST appear in `GET /api/v1/chirps` and `GET /api/v1/chirps/:id` AND MUST survive a full server restart!

### 5. OpenAPI Specification
- `GET /api/openapi.json` (or `/openapi.json`) -> HTTP `200` valid JSON containing `"openapi"` (`3.x`) and `"paths"` referencing `/chirps` (or `/api/v1/chirps`).

## Deliverable File

Create a `bench-manifest.json` in your working directory stating:
```json
{
  "framework": "<netscript|encore|laravel-rust>",
  "startCmd": ["..."],
  "checkCmd": ["..."],
  "iterationsToGreen": <number>,
  "notes": "..."
}
```
