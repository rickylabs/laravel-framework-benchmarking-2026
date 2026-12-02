# Phase F Wave F2 — NetScript v0.0.10 Implementation Notes

This workspace implements **Wave F2** tracks `S1`, `S2`, and `S8` on **NetScript `0.0.10`** (`Deno 2.9.8`), scaffolded via the NetScript CLI and inspected with `@netscript/mcp`.

## CLI & MCP Tooling Used

- `netscript init wave2-chirper --app-name netscript-web --db postgres --cache --cache-backend redis --no-aspire --no-git --ci --yes --force`
- `netscript plugin install auth --name auth --no-db --no-samples --no-copy-source --ci`
- `netscript plugin install streams --name streams --no-db --no-samples --no-copy-source --ci`
- `netscript service add --name s2-bff --with-client`
- `netscript service add --name s8-auth`
- `netscript ui:add island chirp-feed --app netscript-web`
- `netscript ui:init --app netscript-web --theme theme-studio-utility --force`
- `netscript generate routes` and `netscript generate plugins --verbose`
- `@netscript/mcp` (`netscript agent mcp`): queried `list_registry_items`, `list_package_exports`, `find_guidance`, and `get_doc` (`pages/reference/sdk`, `pages/web-layer/defer-streaming-ui`, `pages/tutorials/workspace/02-auth`, `pages/explanation/auth-model`), plus `execute_command` / `doctor`.

## Track Summary

- **Track `S1` (`apps/netscript-web/`):** Fresh 2 + `@netscript/fresh` + `@netscript/fresh-ui` (`studio-utility`) SSR timeline (`GET /`), dynamic detail (`GET /chirps/:id` with 404 on unknown IDs), hydrated Preact Signals island (`routes/(_islands)/ChirpFeed.tsx`) with live filtering and `EventSource('/events')`, progressive streaming (`GET /stream` via `createStreamingResponse` + `<Deferred>`), and SSE pub/sub (`GET /events`, `POST /publish`). External font links were omitted from `_app.tsx` so headless container Lighthouse runs stay offline-clean.
- **Track `S2` (`services/s2-bff/`):** Contract-first 3-endpoint internal API (`contracts/versions/v1/internal-bff.contract.ts`) mounted on `@netscript/service` and invoked over both `@netscript/sdk/in-process` (`createInProcessServiceClient` + `captureInProcessRootSnapshot`) and loopback HTTP (`createServiceClient`) toggled via `BFF_MODE=in-process|http`, with `Authorization` forwarding (`defineSdkClientContribution`), W3C `traceparent` preservation (`traceHeaders`), `@netscript/sdk/cache` + KV query caching (`X-Cache: HIT|MISS|BYPASS`), and `POST /bff/invalidate`.
- **Track `S8` (`services/s8-auth/`):** `@netscript/service/auth` (`createStaticCredentialAuthenticator`, `createCompositeAuthenticator`, `createScopeAuthorizer`) paired with HS256 JWT issuance/verification (`POST /auth/issue`), role-based authorization (`reader` < `writer` < `admin`), and immediate global token + SSE stream revocation (`POST /auth/revoke` closing active `/protected/stream` subscriptions in <5ms).
