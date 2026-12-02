# Enterprise AI Economics: Evaluating Laravel Rust's "LLMs Write Code" Thesis

> **Core Question:** Laravel Rust argues that because LLMs write code faster than ever, teams should pick a fast compiled Rust monolith over dynamic/JS stacks. That thesis holds on **raw CPU-bound HTTP throughput** — but how does it fare when we measure **full-stack enterprise AI economics**: context-window token cost, retrieval precision, tool round-trips, iteration loop latency, and runtime correctness across real multi-capability services?

---

## 1. Targeted Knowledge Retrieval Benchmark (`analysis/retrieval-bench.ts`)

We measured **exact UTF-8 payload bytes**, **estimated tokens** (`Math.ceil(chars / 4)`), and **tool round-trips** across **5 real enterprise engineering tasks** (matching our Enterprise Chirper v2 architecture) using live, reproducible invocations via [`analysis/retrieval-bench.ts`](retrieval-bench.ts) ([raw results JSON](retrieval-bench-results.json)):

1. **Task 1 (`t1-contract-rest-validation`):** Contract-first REST + OpenAPI + Typed Validation (`422`)
2. **Task 2 (`t2-multidb-pooling-migrations`):** Multi-DB Persistence, Connection Pooling & Migrations (`MySQL` + `PostgreSQL`)
3. **Task 3 (`t3-auth-and-rolling-quotas`):** Auth Pipeline + Per-Principal Rolling Rate Quotas (`401`/`403`/`429`)
4. **Task 4 (`t4-durable-queues-dlq`):** Durable Typed Queues, Retries & Dead-Letter Storage
5. **Task 5 (`t5-sse-inprocess-otel`):** Authorized SSE Stream Proxy + In-Process RPC + OpenTelemetry

### 1.1 Corpus Baseline Sizes (What Happens Without Targeted Retrieval)

| Framework | Full Corpus / Index Artifact | Exact Bytes | Est. Tokens (`chars/4`) | Notes |
|---|---|---:|---:|---|
| **NetScript `v0.0.10`** | `.netscript/docs/llms-full.txt` (294 prose files) | `3,262,680` | `813,759` | Generated offline by `netscript agent init --with-docs`; impossible to stuff raw into context. |
| **NetScript `v0.0.10`** | `.netscript/docs/llms.txt` (task router index) | `77,347` | `19,241` | Compact doc map; bypassed completely when using MCP `find_guidance`. |
| **Encore.ts** | `https://encore.dev/llms-full.txt` | `1,923,337` | `480,199` | Full online corpus. |
| **Encore.ts** | `https://encore.dev/llms.txt` (index) | `52,260` | `13,064` | Required once (~13k tokens) to discover exact `.md` URLs unless memorized. |
| **Laravel Rust `0.1.x`** | `laravel/rust-framework/docs/*.md` (64 files) | `1,179,019` | `294,755` | Plus `37,623` bytes across 7 `.agents/skills/*/SKILL.md` files in `laravel/rust` skeleton. |

### 1.2 Per-Task Measured Context Footprint (All 5 Enterprise Tasks)

| Task | NetScript `v0.0.10` (MCP + `deno doc` + Skills) | Encore.ts (`llms.txt` + `.md` pages) | Laravel Rust (`.agents/skills` + raw `docs/*.md`) | NetScript vs. Laravel Rust |
|---|---:|---:|---:|---|
| **T1: REST + OpenAPI + Validation** | `22,100 B` (`5,521 tok`, `5` trips) | `29,233 B` (`7,308 tok`, `4` trips) | `115,401 B` (`28,839 tok`, `6` trips) | **5.22× smaller** (`-23,318 tok`) |
| **T2: Multi-DB + Pooling + Migrations** | `9,804 B` (`2,453 tok`, `4` trips) | `27,021 B` (`6,727 tok`, `4` trips) | `82,732 B` (`20,681 tok`, `5` trips) | **8.44× smaller** (`-18,228 tok`) |
| **T3: Auth + Rolling Quotas (429)** | `26,987 B` (`6,747 tok`, `4` trips) | `12,718 B` (`3,179 tok`, `4` trips) | `52,019 B` (`13,003 tok`, `5` trips) | **1.93× smaller** (`-6,256 tok`) |
| **T4: Durable Queues + DLQ** | `13,330 B` (`3,334 tok`, `3` trips) | `19,928 B` (`4,982 tok`, `3` trips) | `82,277 B` (`20,568 tok`, `4` trips) | **6.17× smaller** (`-17,234 tok`) |
| **T5: SSE Proxy + In-Process + OTel** | `13,567 B` (`3,388 tok`, `4` trips) | `25,534 B` (`6,384 tok`, `4` trips) | `57,339 B` (`14,335 tok`, `3` trips) | **4.23× smaller** (`-10,947 tok`) |
| **Total (5 Tasks, Targeted Docs)** | **`85,788 B` (`21,443 tok`, `20` trips)** | **`114,434 B` (`28,580 tok`, `19` trips)** | **`389,768 B` (`97,426 tok`, `23` trips)** | **4.54× smaller (`-75,983 tok`)** |
| **Total (with Discovery Index Once)** | **`85,788 B` (`21,443 tok`)** | **`166,694 B` (`41,644 tok`)** | **`389,768 B` (`97,426 tok`)** | **1.94× smaller vs. Encore; 4.54× vs. Laravel Rust** |

> **Honest Methodology & Predictive Caveat (Verified vs. Step 1.5 Live Trial):**
> - **Static Retrieval vs. Live Agent Reality:** While this deterministic retrieval benchmark gave NetScript a **`1.94×` context-byte advantage over Encore.ts** (`85,788 B` vs `166,694 B` incl. `llms.txt`), **that static index difference did NOT predict live `flash` trial behavior (`Section 2.2`)**: in the live paired run, Encore needed only **`3` skill/doc reads (`5.21M` total tokens, `46` turns, `317 s`)** vs NetScript's **`12` reads (`10.43M` total tokens, `55` turns, `440 s`)**! NetScript's MCP savings showed up sharply against Laravel Rust's heavy markdown tree (`33` reads / `19.54M` total tokens), while Encore's tiny surface needed fewer iterative reads altogether.
> - NetScript's `contextBytes` (`85,788 B`) measures the exact UTF-8 bytes injected into an LLM context window (`content[0].text` from MCP `find_guidance`/`search_exports`/`list_commands` + `deno doc --filter` stdout + targeted `SKILL.md`). Raw JSON-RPC wire traffic including duplicated `structuredContent` was `127,086 B`.
> - All 5 NetScript `find_guidance` calls hit their exact target sections (`pages/services-sdk/services#openapi-spec-scalar-docs`, `pages/reference/prisma-adapter-mysql`, `pages/reference/service#contract-declared-authentication-and-authorization`, `pages/reference/queue#inspect-and-reprocess-the-dead-letter-queue`, `pages/reference/service#authorizing-stream-proxy-mounts`), though two returned `confidence: "low"` (illustrating why RFC 0004 hybrid retrieval matters).
> - `search_exports` returned exact hits (`score: 100`) for `createTypedQueue` (`294 B`) and `createInProcessTransport` (`287 B`), though complex option parameter types collapse to `options?: unknown` in the static summary — making the paired `deno doc --filter` call (`1–4 KB`) valuable for full TypeScript signatures.
> - **Laravel Rust does ship `.agents/skills/`** (7 skills, `37,623 B`) + `docs-path.sh` in its `laravel/rust` skeleton — we explicitly credit this! However, its skills instruct the agent to locate and read **entire 11–60 KB raw Markdown docs** (`docs/queues.md` = `59,831 B`, `docs/validation.md` = `58,467 B`, `docs/database.md` = `33,672 B`) and provide **zero MCP tools** (`find_guidance`, `find_export`, `list_api_services`, `get_operation_schema`, `analyze_service_performance`).
> - **Encore.ts** also ships `encoredev/skills` and `encore mcp run` (live runtime app introspection for endpoints, DB schemas, and traces), and concise `.md` pages (`5–16 KB`), though it lacks offline framework doc/export search MCP tools (`find_guidance`/`search_exports`), requiring `llms.txt` (`52,260 B`) or skill indexing up front.

---

## 2. Live Agent DX & Iteration Loop Evidence (`AGENT_DX_LOG.md`)

To cross-check our standalone retrieval harness against real end-to-end engineering work, `@netscript-author` recorded full byte, token, tool-call, and gate telemetry (`netscript-deno/AGENT_DX_LOG.md`) while building both the `MySQL 8.4` / `PG 18` parity API (`1,400` / `1,645` SLOC slices) and **Enterprise Chirper v2** (`1,165` SLOC across `5` files):

- **Skill vs. Corpus Compression (`98.22%` reduction):** Loading the 5 core consumer skills generated by `netscript init` (`.agents/skills/{netscript,netscript-build,netscript-operate,deno,aspire}/SKILL.md`) cost **`58,039` bytes (`~14,463.1` est. tokens across `848` lines)** vs. **`3,262,680` bytes (`~813,758.8` est. tokens)** for `llms-full.txt` (`50,755` lines — impossible to stuff into a 200k window).
- **MCP Live Session Footprints (`26` tools / `100` CLI verbs):** Using newline-delimited stdio JSON-RPC (`scripts/mcp-call.ts`):
  - `tools/list` (`26` tools): `34,576` wire JSON bytes (`~8,644` tokens).
  - `list_commands` (`100` CLI verbs): `6,168` payload chars (`~1,542` tokens; `13,395` RPC bytes).
  - `find_guidance` (REST/oRPC, MySQL, Postgres, Queue recipes): `4,948–8,855` payload chars (`1,237–2,214` tokens) with `high` confidence and zero repo grepping.
  - `search_exports` (`withProcedureRateLimit`, `DeadLetterStorePort`): `1,293` chars (`3` matches) and `8,399` chars (`22` matches).
  - *Observed MCP Wire Waste:* Structured MCP tool responses currently emit the payload twice — once inside `result.content[].text` and once inside `result.structuredContent` — inflating JSON-RPC wire bytes by `~2×` (`127,086 B` wire vs `85,788 B` context in our retrieval run).
- **Fast Automated Quality Feedback Loop:** Before containers or Aspire booted, `run-deno-check.ts` validated **`177` workspace `.ts` files with `0` errors**, `run-deno-lint.ts` validated `18` files cleanly, `scan-code-quality.ts` passed (`ok: true`, `0` findings), the Chirper unit/HTTP test passed in **`42 ms`**, and the full Enterprise Chirper v2 test suite (`extended/netscript/enterprise-chirper/service_test.ts`) passed in **`342 ms`** (`336 ms` inside offline container).
- **Real Friction & Context Tax Observed in `v0.0.10`:**
  - `agent init --with-docs` generated `MANIFEST.md` only for the `5` root packages (`@netscript/config`, `contracts`, `kv`, `mcp`, `plugin`), omitting sub-workspace packages (`@netscript/service`, `database`, `queue`, `sdk`), forcing targeted `find_guidance`/`search_exports`/`get_doc` calls to locate `createInProcessServiceClient` (`RFC 0011` draft named `createInProcessRpcLink`, which scored `low` in `find_guidance` and `0` in `find_export`).
  - Combining `@netscript/contracts` helpers with `deno lint` `no-slow-types` forced explicit `z.ZodType<Out, In>` + `Implementer<...>` annotations in `chirps.contract.ts`, and real runtime adapter bugs (`@netscript/prisma-adapter-mysql` missing `allowPublicKeyRetrieval`, `@netscript/database` PG `poolSize` drop, `DenoKvAdapter` + `createTypedQueue` SQLite file-lock collision, and fail-closed `createKvRateLimitStore` CAS contention) still cost debugging turns until caught by container & workload tests.

### 2.1 Verified Build & Single-Edit Iteration Loop (`results/builds/summary.json`)

Every agent edit->verify turn multiplies across a 10–30 turn feature build. `@bench-runner` ran 10 sequential single-file edits across all **12 primary apps** (8 Phase A/B stacks + **4 Phase D2 canonical stacks**) plus 14 cold `--no-cache` Docker builds and 6 clean/incremental pairs (`results/builds/summary.json` / `summary.md`):

| App | Edit -> Check Command | Edit-Check p50 (ms) | p95 (ms) | Min–Max (ms) | Clean -> Inc Build (s) | Cold Docker (s) |
|---|---|---:|---:|---:|---:|---:|
| **`beego-go`** | `go build -mod=readonly -o app .` | **`109.5`** | `135.1` | `102.0–141.0` | `12.89 -> 0.78` (`16.6×`) | `39.24` |
| **`laravel-php`** | `php -l ... && php artisan route:cache` | **`209.1`** | `237.9` | `197.2–240.3` | — | `32.03` |
| **`django-drf`** | `py_compile ... && manage.py check` | **`271.8`** | `314.3` | `253.7–336.5` | — | `22.51` |
| **`rocket`** | `cargo check --offline --locked --bin chirper-rocket` | **`335.0`** | `408.1` | `314.4–421.1` | `46.69 -> 1.24` (`37.6×`) | `79.96` |
| **`laravel-rust`** | `cargo check --offline --locked` | **`391.4`** | `414.8` | `365.3–423.1` | `67.74 -> 1.87` (`36.2×`) | `117.04` |
| **`encore-ts`** | `./node_modules/.bin/tsc --noEmit` | **`574.8`** | `668.3` | `540.4–727.3` | — | `36.30` |
| **`rails`** | `ruby -c ... && bin/rails zeitwerk:check` | **`595.0`** | `629.6` | `564.6–634.9` | — | `37.22` |
| **`netscript-deno`** | `deno check services/chirps/src/main.mysql.ts` | **`930.3`** | `1,006.9` | `884.2–1,048.7` | — | `32.52` *(compiled AOT: `34.29` / `34.99` PG)* |
| **`dotnet-aspnet`** | `dotnet build ChirperApi.csproj -c Release --no-restore` | **`1,156.8`** | `1,230.0` | `1,006.1–1,235.6` | `1.28 -> 1.11` (`1.2×`) | **`18.16`** |
| **`nestjs`** | `./node_modules/.bin/tsc --noEmit` | **`1,328.5`** | `1,490.2` | `1,173.6–1,557.6` | `2.77 -> 2.63` (`1.1×`) | `56.65` |
| **`nextjs`** | `./node_modules/.bin/tsc --noEmit` | **`1,355.3`** | `1,820.8` | `1,225.4–1,849.5` | — | `62.85` |
| **`java-spring`** | `mvn -B -q -o compile` | **`2,948.4`** | `3,169.5` | `2,695.4–3,219.9` | `4.25 -> 4.32` (`1.0×`) | `48.96` |

**Honest Trade-Offs & Check-Depth / Execution Notes Exposed by `bench-builds.ts`:**
- **Execution equivalence (`harness/bench-builds.ts:555-659`):** All `12` edit-loop suites executed identically inside a single already-warmed `--cpus=4.0 --cpuset-cpus=4,5,12,13 --memory=8g` DinD toolchain container via one `docker exec` loop timing pure internal `date +%s%N` around `${actualCheckCmd}` (not `docker exec` per-iteration IPC), with offline/warm caches prepared once before trial 1.
- **Non-equivalent verification depth across commands:** As recorded in `harness/bench-builds.ts:414-533`, the 12 commands test materially different guarantees: `laravel-php` (`php -l` single-file syntax lint + `route:cache`), `django-drf` (`py_compile` + `manage.py check`), and `rails` (`ruby -c` + `zeitwerk:check`) perform syntax/framework boot checks rather than static whole-program type checking (`tsc --noEmit`, `deno check`, `cargo check`) or full native/bytecode compilation (`go build`, `dotnet build`, `mvn compile`).
- **Phase D2 Edit-Check Ranking Shift:** While `deno check services/chirps/src/main.mysql.ts` (`930.3 ms` p50) trailed `beego-go` (`109.5 ms`), `laravel-rust` `cargo check` (`391.4 ms`), and `encore-ts` `tsc` (`574.8 ms`), **NetScript beat all four canonical enterprise defaults**: `dotnet build` (`1,156.8 ms`), `nestjs` `tsc` (`1,328.5 ms`), `nextjs` `tsc` (`1,355.3 ms`), and `mvn compile` (`2,948.4 ms`)! Decorator-heavy TypeORM (`nestjs`) and Next.js + Prisma 7 client ASTs (`nextjs`) more than double `tsc` time relative to `encore-ts` (`574.8 ms`).
- **Cold Docker & Clean/Incremental Builds:** `.NET 9` (`dotnet-aspnet`) delivered the fastest cold Docker `--no-cache` build (**`18.16 s`**) across all 14 targets, followed by `django-drf` (`22.51 s`) and NetScript (`32.52 s` source; `34.29 s` / `34.99 s` compiled AOT) — all far faster than `laravel-rust` (`117.04 s`), `rocket` (`79.96 s`), `nextjs` (`62.85 s`), `nestjs` (`56.65 s`), and `java-spring` (`48.96 s`). Note `nestjs` (`2.77 -> 2.63 s`), `dotnet-aspnet` (`1.28 -> 1.11 s`), and `java-spring` (`4.25 -> 4.32 s`) start fast cleanly (unlike Rust `67.74 s`), so clean vs incremental ratios are `~1.0×–1.2×`.

### 2.2 Step 1.5 — 3-Lane Paired Live AI Build-Cost Trial (`results/ai-bench/summary.json`)

To test Laravel Rust's "LLMs write code" thesis directly in live execution rather than via static context measurements alone, three isolated fresh starter sandboxes (`/tmp/ai-bench-{netscript,encore,laravel-rust}`) were simultaneously built by independent sessions running the same model (`flash` / `gemini-4-hydrogen-tiered-high`) against `extended/ai-bench/spec.md` with zero access to grading tests, then scored post-hoc by `extended/ai-bench/run-suite.ts` including a full process stop and `--after-restart` persistence check (`id=56`).

> **Trial Methodological Caveats (`n=1`):**
> - Single run (`n=1`) executed concurrently across all 3 lanes on a shared `AMD Ryzen 7 255` host.
> - **Framework versions & build wrapper asymmetry:** The Docker runtime benchmark tested **`laravel-rust 0.1.0`** (`laravel-rust/Cargo.toml`), whereas Step 1.5's AI starter used **`Laravel for Rust 0.1.4`** and ran compilation/checks inside Docker DinD via `bash ./rust-dind.sh check|serve` (`results/ai-bench/lane-laravel-rust.json:5-13`) rather than native host `cargo`, adding container/shell overhead to Laravel Rust's shell tool timing.
> - **`iterationsToGreen` (`5` across all 3 lanes)** was self-reported by each lane inside `bench-manifest.json` (`extended/ai-bench/spec.md:77`), not independently logged per probe.

| Metric | Lane A: **NetScript `v0.0.10`** | Lane B: **Encore.ts `v1.58.10`** | Lane C: **Laravel for Rust `0.1.4`** |
|---|---:|---:|---:|
| **Frozen Conformance + Restart Score** | **`10 / 10` (`100%`)** | **`10 / 10` (`100%`)** | **`10 / 10` (`100%`)** |
| **Restart Persistence (`id=56`)** | Pass | Pass | Pass |
| **Validation / Rate-Limit / OpenAPI** | `422` / GCRA `Retry-After=12` / `OpenAPI 3.1.1` (auto) | `400` / SQL window `Retry-After=60` / `OpenAPI 3.0.0` (`encore gen`) | `422` / `Throttle` `Retry-After=12` / `OpenAPI 3.0.3` (hand-written) |
| **Wall Clock (`created_at` span)** | **`440.0 s`** (`7m 20s`) | **`317.0 s`** (`5m 17s`) | **`562.0 s`** (`9m 22s`) |
| **Assistant Turns** | **`55`** | **`46`** | **`85`** |
| **Total Tool Calls** | **`119`** (`34` shell, `55` read) | **`74`** (`28` shell, `27` read) | **`158`** (`74` shell, `57` read) |
| **Skill / Docs Reads** | **`12`** | **`3`** | **`33`** |
| **Uncached Input Tokens** | `310,242` | `297,231` | `404,370` |
| **Cache-Read Input Tokens** | `10,061,968` | `4,877,339` | `19,067,886` |
| **Output + Thinking Tokens** | `61,704` | `39,734` | `63,466` |
| **Uncached + Output Tokens** | **`371,946`** (`371.9k`) | **`336,965`** (`337.0k`) | **`467,836`** (`467.8k`) |
| **Total Logged Tokens (incl. cache reads)** | **`10,433,914`** (`10.43M`) | **`5,214,304`** (`5.21M`) | **`19,535,722`** (`19.54M`) |
| **Hand-Authored Code SLOC** | `956` (`17` touched files) | `441` (`11` touched files, `+346` gen `openapi.json`) | `767` (`18` touched files, incl. `173` hand `openapi.rs`) |
| **Total Workspace Non-Generated SLOC** | `98,208`* | `1,028` | `1,213` |
| **Isolation Violations** | **`0`** | **`0`** | **`0`** |

*\*Note: `netscript init` scaffolds `apps/ai-bench-netscript-web/assets/tokens.json` (`81,684` lines) + the Fresh 2 starter UI alongside the backend workspace.*

**What the Live 3-Lane Trial Proves (Symmetrically Across Both Token Axes + Pre-Training Familiarity Confounder):**
1. **Pre-Training Familiarity Confounder (Important Methodological Lens):** Neither **NetScript `v0.0.10`** nor **Laravel for Rust `0.1.4`** exists in the LLM's pre-training weights, whereas **`Encore.ts` and `node:sqlite`** are well represented in public pre-training corpora — helping explain why Encore needed only **`3` skill/doc reads** while greenfield unfamiliar frameworks needed external docs (`12` for NetScript, `33` for Laravel Rust even though Laravel Rust transfers 1:1 PHP Laravel + Axum conventions!). Meanwhile, NetScript's `--api-only` gap and UI coupling (`apps/` / `81,684`-line `tokens.json`) genuinely inflated SLOC (`956` vs `441`). Because greenfield starter builds confound corpus familiarity with framework ergonomics, **follow-up Phase E includes warm-repository change-request & bug-fix tasks (`#5`–`#6` scale)** specifically to evaluate steady-state AI engineering after initial familiarity is equalized.
2. **NetScript vs. Laravel for Rust (`0.1.4`):** Even with Cargo dependencies pre-warmed on DinD and partial PHP-Laravel + Axum transfer, Laravel Rust required **`562.0 s`**, **`85` turns**, **`74` shell commands** (`./rust-dind.sh`), **`33` skill/doc reads**, **`467.8k` uncached+output tokens**, and **`19.54M` total logged tokens** (plus `173` lines of hand-authored `src/http/handlers/openapi.rs` because `laravel-rust` lacks an OpenAPI generator). NetScript finished **`21.7%` faster (`440.0 s`)** with **`35.3%` fewer turns (`55`)**, **`54.1%` fewer shell calls (`34`)**, **`63.6%` fewer doc/skill reads (`12`)**, **`20.5%` fewer uncached+output tokens (`371.9k` vs `467.8k`)**, and **`46.6%` fewer total logged tokens (`10.43M` vs `19.54M`)**, while deriving `OpenAPI 3.1.1` automatically from Zod + oRPC.
3. **Encore.ts (`v1.58.10`) vs. NetScript:** **Encore.ts beat NetScript on every build-efficiency metric**: Encore finished **`28.0%` faster (`317.0 s` vs `440.0 s`)** with **`16.4%` fewer turns (`46` vs `55`)**, **`53.9%` fewer hand SLOC (`441` vs `956`)**, **`9.4%` fewer uncached+output tokens (`337.0k` vs `371.9k`)**, and **`50.0%` fewer total logged tokens (`5.21M` vs `10.43M`)** — contradicting our static Section 1 retrieval prediction (`1.94×` NetScript edge over Encore) because Encore's concise API pattern + pre-training familiarity took just `3` doc reads (`12` NetScript). The architectural trade-off: Encore has no ORM/SQLite primitive or built-in GCRA rate limiter, forcing **`195` lines of hand-written raw `node:sqlite` SQL + fixed-window throttling** (`chirper/db.ts`, `Retry-After=60`), whereas NetScript supplied Prisma 7, `@netscript/service/auth`, and mathematical GCRA (`Retry-After=12`) natively.
4. **Real Ergonomics Gap Exposed on NetScript:** Lacking an `--api-only` / `--headless` flag on `netscript init` (`98,208` workspace lines including `tokens.json`) plus sibling UI coupling forced the NetScript agent to repair `apps/ai-bench-netscript-web/lib/scaffold-records.ts` (`87` SLOC) after updating `chirps.contract.ts`, contributing to `956` hand SLOC (`10.43M` total tokens vs `5.21M` Encore).

What the retrieval benchmark already proves conceptually — and what edit->check latency directly amplifies — is **multiplicative AI cost across turns**:
- On a multi-turn coding task (say 12–25 agent turns), reading `~97.4k` tokens of raw Laravel Rust docs + skills early in the conversation inflates **every subsequent turn's cached/uncached input context** unless compacted, whereas NetScript's deterministic `find_guidance` + `deno doc --filter` pulls only `~21.4k` tokens across all 5 domains (`~4.3k` tokens per enterprise capability).
- Worse, Laravel Rust's `inventory`-based macro discovery carries a silent footgun explicitly documented in its own `queues-and-workflows/SKILL.md`: *"Always declare new modules in `src/lib.rs` and submodules in `mod.rs`—if you forget a `mod` line, Rust skips the file without a warning and nothing in it runs."* In NetScript, `netscript generate` + `doctor` + `deno check` verify module wiring explicitly and fail loudly on registry drift.

---

## 3. Real-World Enterprise Architecture Comparison: Building "Enterprise Chirper v2"

Compare what it takes (for a human or coding agent) to build **Enterprise Chirper v2** — a production endpoint suite with authenticated `POST /api/v1/chirps`, strict `422` validation, per-principal rolling quotas (`429 + Retry-After`), durable async queue + DLQ, authorized real-time streaming, OpenAPI + Scalar docs + typed SDK, zero-hop in-process BFF call, and W3C OpenTelemetry trace correlation:

| Enterprise Requirement | NetScript `v0.0.10` | Laravel Rust `0.1.x` | Encore.ts `v1.x` |
|---|---|---|---|
| **Single-Source API Contract (`422` + OpenAPI 3.1 + Scalar + RPC + SDK)** | **1st-party unified:** One `@netscript/contracts` Zod 4 file emits REST `/api/v1/*`, oRPC `/api/rpc/*`, `/api/openapi.json`, Scalar `/api/docs`, and `@netscript/sdk` client. | **Fragmented:** `Valid<T>` + `#[derive(Validate)]` handles `422` JSON, but **no OpenAPI generator, no Scalar UI, no RPC projection, no generated client SDK**. | **Partial:** TypeScript `api()` + `encore gen client` generates TS/JS client and local API explorer; OpenAPI export is experimental (`--lang=openapi`), no Scalar/oRPC dual protocol. |
| **Auth + Contract Policy + In-Process Parity** | **1st-party (`RFC 0011` + `0012`):** `accessMeta` + `ServiceBuilder` procedure auth pipeline enforces identical policy across HTTP, `@netscript/sdk/in-process`, and `ServiceBuilder.start()` `createRouterClient`. | **1st-party monolith:** `#[policy]` + middleware protects HTTP routes; internal Rust function calls bypass HTTP completely (manual policy call if invoked internally). | **1st-party (`authHandler`):** Protects `auth: true` endpoints; internal `~encore/clients` calls inherit auth metadata via Rust runtime. |
| **Per-Principal Rolling Quotas (`429 + Retry-After`)** | **1st-party GCRA (`RFC 0008`):** `withProcedureRateLimit({ policy: { kind: 'gcra', burst } })` post-auth with confirmed Redis `EXEC`, KV, or Memory store + automatic `Retry-After`. | **1st-party fixed/sliding cache throttle:** `Throttle` middleware + `Limit::per_minute()` over Redis/DB/Memory; no mathematical GCRA spec. | **Manual:** Must build custom middleware + Redis `CacheCluster` rate counter (`encore.dev/storage/cache`). |
| **Durable Async Queue + Retries + DLQ** | **1st-party (`@netscript/queue`):** `createTypedQueue` validates payloads with Zod, runs over Deno KV, Redis/Garnet, PG, or RabbitMQ with typed `DeadLetterStorePort`. | **1st-party (`#[job]`):** `Queueable` over DB/Redis/SQS with retries & `failed_jobs` table. | **1st-party (`PubSub`):** `Topic` + `Subscription` (local/NSQ/GCP/AWS) with retry/DLQ config, **requires Encore's runtime/cloud broker**. |
| **Authorized Real-Time Feed (SSE/WS)** | **1st-party (`RFC 0009`):** `withStreamProxy` + `@netscript/kv` `watch()` / `plugin-streams` re-checks auth **before every SSE batch & offset frame** (bearer + cookie CSRF protection). | **1st-party WS (`Reverb`):** WebSocket broadcasting (`channels.rs` private/presence auth on handshake); no per-batch SSE offset proxy. | **1st-party WS (`api.streamOut`):** Typed WebSocket handshake auth; no durable offset-replay SSE proxy. |
| **Zero-Hop Internal BFF Call + OTel Trace** | **1st-party (`RFC 0011` + `@netscript/telemetry`):** `createInProcessTransport` preserves W3C `traceparent`, `AsyncLocalStorage.snapshot()`, and auth headers over `app.fetch` (or `createRouterClient` direct). | **Native Rust fn + `tracing`:** Direct async call in one process + `tracing-opentelemetry` feature (`OTEL_EXPORTER_OTLP_ENDPOINT`). | **1st-party (`~encore/clients`):** Typed Rust-marshalled service calls + automatic trace correlation in Encore dashboard. |
| **Local Multi-Service Ops & Agent Introspection** | **Aspire 17 + 26-tool MCP:** Auto-provisions DB + Garnet/Redis + services + background workers; MCP inspects OpenAPI schemas, DB bottlenecks, and OTel spans. | **Single binary + external Compose:** `cargo run` + local MySQL/PG/Redis; no MCP runtime/telemetry server. | **Encore daemon + `encore mcp run`:** Auto-provisions PG/PubSub/Redis via Docker + visual infra graph + local MCP runtime/trace inspection. |

---

## 4. Bridge Note: Pairing Runtime Benchmarks with `@netscript/bench` into a Tri-Axis Evaluation Standard

The industry's classic HTTP benchmarks (TechEmpower, Laravel's Chirper `k6` benchmark) measure **only Axis 1 (single-endpoint runtime throughput)**. Meanwhile, `/home/agent/projects/netscript/repo/packages/bench/` (`@netscript/bench`) explicitly stakes out the complementary thesis in its `POSITIONING.md`:

> *"NetScript competes on AI-agent build-efficiency, not runtime throughput."*

Inspecting `packages/bench/` (`v0.0.10`: `bench.config.ts`, `src/domain/metrics.ts`, `src/application/scoring/scorer.ts`) shows how NetScript already formalized the **Build-Efficiency Axis** with frozen black-box HTTP suites (`t1-storefront-api`, `t2-saga-queue-cron`) evaluated after every assistant turn across four scored metrics:

| `@netscript/bench` Metric | Direction | Anchor (`worst -> best`) | `default` Weight | `encore-parity` Weight |
|---|---|---|---:|---:|
| `test_pass_rate` | Higher is better | `0 -> 1` | `0.45` | `0.50` |
| `turns_to_green` | Lower is better | `80 -> 5` | `0.15` | `0.20` |
| `cost` (USD) | Lower is better | `$2.00 -> $0.05` | `0.10` | `0.15` |
| `wall_seconds` | Lower is better | `900 -> 60` | `0.10` | `0.15` |
| `lines_of_code` | Report-only | — | `0.00` | `0.00` |

*(Plus a `0.20` rubric reserve in `default`, pinned via `RunManifest` and `MODEL_PRICING`.)*

### Proposed Tri-Axis Framework Evaluation Standard (2026)

Combining this study's empirical runtime/footprint measurements with `@netscript/bench` yields a **complete, non-gaming framework scorecard** for modern engineering teams:

1. **Axis 1 — Runtime & Resource Footprint (This Benchmark: Phase A/B/C):**
   - Steady p50/p95/p99 latency, 0-fail saturation RPS (`ramp` + `ceiling`), 1-vCPU efficiency, peak RSS MiB, container image MB, cold-start TTFB, and clean/incremental build time.
   - *Who tends to win:* `laravel-rust`, `rocket`, `beego-go`, and `encore-ts` (Rust-offloaded HTTP/SQLx).
2. **Axis 2 — Enterprise Capability & Safety Parity (`analysis/feature-matrix.md` + Single-Burst NetScript Workload E4 `n=1`):**
   - Contract-first OpenAPI/SDK, auth/policy parity across HTTP + in-process (`RFC 0011`/`0012`), GCRA rolling quotas (`RFC 0008`), revocable SSE streams (`RFC 0009`), compensating sagas, multi-DB/queue adapters, OTel, and polyglot compute escape hatches (`RFC 0000-*`). *(Note: E3/E4 ran only on NetScript as `n=1` bursts, proving concurrent feature composition alongside trade-offs like SQLite KV `authWrite` p50 `86.6 ms` vs HTTP `44.6 ms` and `0.96×` aggregate E4 BFF RPS.)*
   - *Who tends to win:* `NetScript v0.0.10` (broadest integrated enterprise + multi-surface contract spine) and `Laravel Rust` (for Rust-only monoliths).
3. **Axis 3 — AI-Agent Build & Retrieval Efficiency (`@netscript/bench` + `analysis/retrieval-bench.ts` + Step 1.5 Live Trial + Edit->Check Loop):**
   - `test_pass_rate`, `turns_to_green`, USD `cost`, `wall_seconds`, targeted MCP/doc retrieval token footprint (`21.4k` vs `97.4k` tokens), live paired build telemetry (`Encore` `317s` / `46t` / `337.0k` uncached+out / `5.21M` total < `NetScript` `440s` / `55t` / `371.9k` / `10.43M` < `Laravel Rust` `562s` / `85t` / `467.8k` / `19.54M`), and edit->check iteration latency.
   - *Why it completes the picture:* On real enterprise applications, developer + LLM iteration cost and correctness-per-turn dominate total cost of ownership up to the point where a single 1-vCPU service actually saturates — and when specific hot paths *do* saturate, NetScript's RFC `0000-*` polyglot worker/FFI roadmap *(vendor-cited `17.6×` FFI speedup; unbenchmarked here)* provides a path to native compute without rewriting the platform.
