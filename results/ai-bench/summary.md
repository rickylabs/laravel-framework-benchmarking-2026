# Step 1.5 — 3-Lane Paired AI Build-Cost Trial (`extended/ai-bench/spec.md`)

**Protocol:** Three isolated fresh starter sandboxes (`/tmp/ai-bench-{netscript,encore,laravel-rust}`) driven simultaneously by identical instructions against `extended/ai-bench/spec.md` using the same model (`flash` / `gemini-4-hydrogen-tiered-high`), same `self` toolset, and strict isolation (zero access to `frozen-suite.ts`, `run-suite.ts`, or benchmark repos). All implementations were graded post-hoc with `extended/ai-bench/run-suite.ts` including a full process stop and fresh restart persistence check (`--after-restart`).

## Paired Results (`results/ai-bench/summary.json`)

| Metric | Lane A: **NetScript `v0.0.10`** | Lane B: **Encore.ts `v1.58.10`** | Lane C: **Laravel for Rust `0.1.4`** |
|---|---:|---:|---:|
| **Frozen Conformance Score** | **`10 / 10` (`100%`)** | **`10 / 10` (`100%`)** | **`10 / 10` (`100%`)** |
| **Restart Persistence Probe** | Pass (`id=56`) | Pass (`id=56`) | Pass (`id=56`) |
| **Validation / Rate-Limit / OpenAPI** | `422` / GCRA `Retry-After=12` / `OpenAPI 3.1.1` (auto) | `400` / SQL window `Retry-After=60` / `OpenAPI 3.0.0` (`encore gen`) | `422` / `Throttle` `Retry-After=12` / `OpenAPI 3.0.3` (hand-written) |
| **Self-Reported Fix Iterations** | `5` | `5` | `5` |
| **Wall Clock (`created_at` span)** | **`440.0 s`** (`7m 20s`) | **`317.0 s`** (`5m 17s`) | **`562.0 s`** (`9m 22s`) |
| **Assistant Turns** | **`55`** | **`46`** | **`85`** |
| **Total Tool Calls** | **`119`** (`34` shell, `55` read) | **`74`** (`28` shell, `27` read) | **`158`** (`74` shell, `57` read) |
| **Skill / Docs Reads** | `12` | `3` | `33` |
| **Uncached Input Tokens** *(exact logged)* | `310,242` | `297,231` | `404,370` |
| **Cache-Read Input Tokens** *(exact logged)* | `10,061,968` | `4,877,339` | `19,067,886` |
| **Output + Thinking Tokens** *(exact logged)* | `61,704` | `39,734` | `63,466` |
| **Uncached + Output Tokens** | **`371,946`** | **`336,965`** | **`467,836`** |
| **Total Logged Tokens (incl. cache reads)** | **`10,433,914`** | **`5,214,304`** | **`19,535,722`** |
| **Hand-Authored Code SLOC** *(excluding generated schemas & `openapi.json`)* | `956` (`17` touched files) | `441` (`11` touched files, `+346` gen `openapi.json`) | `767` (`18` touched files, incl. `173` hand `openapi.rs`) |
| **Total Workspace Non-Generated SLOC** | `98,208`* | `1,028` | `1,213` |
| **Isolation Violations** | **`0`** | **`0`** | **`0`** |

*\*Note on workspace SLOC: `netscript init` scaffolds the full Fresh 2 web UI + Studio design-system showcase (`apps/ai-bench-netscript-web/assets/tokens.json` alone is `81,684` lines) alongside the backend service. Wait-agnostic authoring effort is therefore measured accurately by **Hand-Authored Code SLOC** and git baseline diff, while total workspace size flags an ergonomics critique: `netscript init` has no `--api-only` / `--headless` toggle yet when a team only wants an API service.*

## Key Engineering Takeaways from the Paired Trial

1. **NetScript vs. Laravel for Rust (AI Build Economics):** On the identical `flash` model, **NetScript finished `21.7%` faster (`440s` vs `562s`), needed `35.3%` fewer assistant turns (`55` vs `85`), ran `54.1%` fewer shell commands (`34` vs `74`), used `20.5%` fewer uncached+output tokens (`371.9k` vs `467.8k`), and consumed `46.6%` fewer total logged tokens (`10.43M` vs `19.54M`)** than Laravel for Rust — even though Rust dependencies were already pre-compiled on DinD. Laravel Rust's `173`-line hand-authored OpenAPI handler (`src/http/handlers/openapi.rs`) was also zero lines in NetScript (`withOpenAPI` auto-derived OpenAPI `3.1.1` directly from the Zod + oRPC contract) and CLI-generated in Encore.
2. **NetScript vs. Encore.ts (Primitives vs. Boilerplate):** **Encore.ts won raw speed (`317s`, `46` turns, `441` hand-authored code SLOC, `5.21M` total tokens)** because a minimal Encore app requires no multi-package workspace ceremony (`api()`, `authHandler`, `Gateway`, `encore gen client --lang=openapi`). However, Encore had to fall back to `195` lines of raw `node:sqlite` SQL + hand-rolled fixed-window rate-limiter queries because Encore provides no ORM (`Prisma`) and no built-in SQLite or GCRA rate-limiter primitive — whereas NetScript gave typed Prisma 7 queries, cross-workspace contract breakage detection (catching stale references in `apps/ai-bench-netscript-web/lib/scaffold-records.ts` at typecheck time), `@netscript/service/auth`, and built-in GCRA rate limiting (`@netscript/service/rate-limit`) out of the box.
3. **Where NetScript Paid Extra AI Tokens:** NetScript required `956` SLOC across Clean Architecture layers (`contracts/`, `database/sqlite/`, `domain/`, `application/`, `adapters/`, `routers/`, `app.ts`, `main.ts`) plus fixing the sibling Fresh starter app when changing the shared `chirps` contract (`scaffold-records.ts`), contributing to `~2.0×` Encore's cache-read volume (`10.06M` vs `4.88M`) despite nearly identical uncached+output token cost (`371.9k` vs `337.0k`, `+10.4%`).
