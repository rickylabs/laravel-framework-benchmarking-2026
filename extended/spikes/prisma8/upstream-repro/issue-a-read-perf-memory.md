<!-- Proposed Title: Runtime read-path CPU overhead and memory footprint in @prisma/orm-postgres (1.79x-6.89x slower than pg on PostgreSQL 18) -->

### Package and version

- `@prisma/orm-postgres@8.0.0-rc.28` (1-vCPU container service runs also observed on `8.0.0-rc.27`)
- `@prisma/orm-family-sql@8.0.0-rc.28`
- `@prisma/orm-framework@8.0.0-rc.28`
- `@prisma/orm-target-postgres@8.0.0-rc.28`
- `prisma@8.0.0-rc.39`
- `pg@8.23.1`, `temporal-polyfill@1.0.9`

### What happened?

Read queries through `@prisma/orm-postgres` incur substantial per-query CPU overhead and process RSS/heap inflation compared to using `pg.Pool` directly on PostgreSQL 18, affecting **both** plain single-table primary-key lookups (no `.include()`) and relation `.include('author')` queries. Even precompiled `db.prepare(...)` statements remain `1.79×–3.26×` slower than raw `pg.Pool`.

#### 1. Standalone minimal 2-table reproduction (`8.0.0-rc.28`, `c=16`, 4s per mode)

Comparing `db.orm.public.Post...` and `db.prepare(...)` against `pg.Pool` on identical `users` (10 rows) / `posts` (1,000 rows) tables. Both clients are initialized in one process, and all 8 modes execute sequentially within that single process; RSS and heap columns report **end-of-mode snapshots** taken via `process.memoryUsage()` / `Deno.memoryUsage()`.

> Note: `include-pk`, `prepared-include-pk`, and `include-page` vs `raw-include-*` are **end-to-end comparisons** (Prisma relation JSON aggregation on PostgreSQL + ORM decoding vs flat SQL `JOIN` rows returning `pg` row objects); the raw-join baseline does not perform JSON aggregation on the server.

**Node `v26.8.2` (`node --experimental-strip-types`):**

| Mode | Ops (4s) | RPS | vs raw `pg` (e2e) | p50 (ms) | p95 (ms) | p99 (ms) | End-of-mode RSS (MiB) | End-of-mode heap used (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `raw-plain-pk` | 150,981 | 37,741.9 | 1.00× | 0.371 | 0.752 | 1.141 | 194.9 | 86.8 |
| `plain-pk` | 21,921 | 5,479.6 | **6.89× slower** | 2.674 | 5.223 | 6.964 | 335.7 | 143.4 |
| `prepared-plain-pk` | 46,275 | 11,567.7 | **3.26× slower** | 1.211 | 2.528 | 3.247 | 304.2 | 189.6 |
| `raw-include-pk` | 100,927 | 25,227.6 | 1.00× | 0.583 | 1.177 | 1.536 | 309.8 | 185.4 |
| `include-pk` | 17,580 | 4,394.3 | **5.74× slower** | 3.181 | 6.194 | 8.237 | 376.9 | 89.3 |
| `prepared-include-pk` | 33,336 | 8,332.1 | **3.03× slower** | 1.645 | 3.568 | 4.922 | 364.8 | 85.7 |
| `raw-include-page` (50 rows + count) | 25,391 | 6,345.3 | 1.00× | 2.419 | 4.327 | 5.300 | 365.5 | 84.9 |
| `include-page` (50 rows + count) | 4,302 | 1,073.5 | **5.91× slower** | 14.103 | 20.859 | 27.157 | 368.7 | 80.2 |

**Deno `2.9.8`:**

| Mode | Ops (4s) | RPS | vs raw `pg` (e2e) | p50 (ms) | p95 (ms) | p99 (ms) | End-of-mode RSS (MiB) | End-of-mode heap used (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `raw-plain-pk` | 118,731 | 29,680.7 | 1.00× | 0.481 | 0.957 | 1.388 | 215.2 | 98.4 |
| `plain-pk` | 36,946 | 9,236.0 | **3.21× slower** | 1.559 | 3.144 | 4.206 | 336.4 | 147.8 |
| `prepared-plain-pk` | 66,422 | 16,604.1 | **1.79× slower** | 0.818 | 1.954 | 2.711 | 296.4 | 181.0 |
| `raw-include-pk` | 97,937 | 24,479.8 | 1.00× | 0.573 | 1.194 | 1.918 | 312.6 | 186.7 |
| `include-pk` | 22,500 | 5,622.6 | **4.35× slower** | 2.526 | 4.889 | 6.906 | 350.0 | 218.5 |
| `prepared-include-pk` | 53,607 | 13,401.4 | **1.83× slower** | 1.089 | 2.331 | 3.347 | 302.5 | 183.0 |
| `raw-include-page` (50 rows + count) | 22,238 | 5,557.3 | 1.00× | 2.767 | 4.691 | 5.988 | 307.6 | 178.0 |
| `include-page` (50 rows + count) | 5,469 | 1,365.3 | **4.07× slower** | 11.224 | 15.369 | 18.393 | 351.2 | 225.1 |

In a separate container benchmark on PostgreSQL 18 (`1` app vCPU, `4` database vCPUs) comparing `@prisma/orm-postgres@8.0.0-rc.27` against **Prisma 7** and raw `pg`: isolated ORM read throughput was `2.35×–3.32×` lower than Prisma 7 (e.g., PK lookup at `2,225.76` RPS vs `7,397.57` RPS on Prisma 7 and `9,245.39` RPS on raw `pg`), mixed HTTP+DB ceiling saturated at `323.8` RPS vs `919.9` RPS on Prisma 7 (`2.84×` lower), and **peak app-container memory** reached `485.3 MiB` vs `177.0 MiB` on Prisma 7 (`2.74×` higher; `787.2` vs `656.4 MiB` under mixed HTTP+DB saturation).

#### 2. Verified V8 CPU profile hotspots (`deno run --cpu-prof --cpu-prof-interval=250`, 5s per mode)

1. **Unprepared fluent collection / AST rebuild (`plain-pk` 18,061 samples; `include-pk` 17,500 samples):**
   - `CollectionBase` constructor calls `this.#installAggregateReducers()` (`@prisma/orm-family-sql/dist/orm-client.mjs:7802, 7809-7819`), invoking `Object.defineProperty` per aggregate reducer on every collection clone (`where()` / `orderBy()` / `limit()` / `offset()` via `#cloneSelf`, and `.include()` via `#cloneWithRow` at `7977` — both clone paths construct a fresh `CollectionBase` instance). `#installAggregateReducers` alone accounts for **3.1%** self-time (`567` samples) in `plain-pk` and **3.0%** (`524` samples) in `include-pk`.
   - Every query AST constructs `frozenCodecRef(codec)` (`@prisma/orm-family-sql/dist/types-CEsd3U_N-B6bWK-pT.mjs:14-22`), which calls `structuredClone(codec.typeParams)` whenever `codec.typeParams !== undefined` and recursively deep-freezes the clone. `structuredClone` (`1.7%` / `305` samples in `plain-pk`; `2.7%` / `464` samples + `1.0%` / `175` native `op_structured_clone` in `include-pk`) is absent from top frames in `prepared-plain-pk`.
   - Query preparation also traverses parameter refs (`collectParamRefs` at `types-CEsd3U_N-B6bWK-pT.mjs:1302`, **1.0%** / `175` samples in `include-pk`), compiles/lowers the plan, and rebuilds decode contexts per call.

2. **Per-query execution, generator wrapping, and async cell decoding (hits ALL queries including `db.prepare` — `prepared-plain-pk` 17,329 samples):**
   - `first()` routes through `activityHandle` (`@prisma/orm-family-sql/dist/exports-BE0h6_uW-BNNLkCqK.mjs:2066-2123`: **1.9%** / `331` samples in `prepared-plain-pk`, **1.2%** / `223` in `plain-pk`), async generator/iterator wrappers (**825 / 17,329** samples, **4.76%** combined self-time in `prepared-plain-pk`, `1.4% + 1.3% + 1.2% + 0.8%` individually rounded): `AsyncIterableResult.toArray()` async IIFE (`@prisma/orm-framework/dist/runtime-BlY0wJT6.mjs:378-383`: **1.4%** / `246`), `mapResultRows` `generator` (`@prisma/orm-family-sql/dist/orm-client.mjs:907-911`: **1.3%** / `232`), `streamDecodedRows` (`@prisma/orm-family-sql/dist/exports-BE0h6_uW-BNNLkCqK.mjs:2217`: **1.2%** / `210`), and `runPreparedQueryAgainstQueryable` `generator` (`exports-BE0h6_uW-BNNLkCqK.mjs:2388`: **0.8%** / `137`), followed by `decodeRow` (`1092-1123`).
   - `decodeRow` (`exports-BE0h6_uW-BNNLkCqK.mjs:1092-1123`) allocates a `tasks` array per row, invokes `async function decodeField` + `await raceAgainstAbort(Promise.all(tasks), ...)` per row even when codecs are synchronous (**4.0%** `decodeRow` + **2.0%** `decodeField` + **1.5%** `streamDecodedRows` = **7.5%** self-time on 50-row `include-page`).
   - Timestamp decoding runs `decodeDate` (`@prisma/orm-target-postgres/dist/codecs-CtgKDV0B-DvqaOk-6.mjs:448-468`, **1.8%** in `include-page`) -> `readWritten` (`@prisma/orm-framework/dist/codec-gdqh7jfs.mjs:172`, **5.7%** self-time / `1,052` samples in `include-page`, **1.5%** in `prepared-plain-pk`, **1.1%** in `plain-pk`).
   - Garbage collection accounts for **5.5%–6.8%** of total V8 CPU samples across all four profiled ORM modes.

3. **Relation `.include()` payload decoding (`include-page` 18,325 samples):**
   - `decodeRow` (`exports-BE0h6_uW-BNNLkCqK.mjs:1116`) runs `decodeIncludeAggregate(entry.alias, entry.value)` (**2.2%** / `405` samples) on relation aggregate fields before ORM relation mapping.
   - `decodeIncludePayload` (`orm-client.mjs:3037-3065`) calls `parseIncludedRows` (`3040`), resolves column bindings, and passes `rawChildren` into `consumeRowInclude` (`3061`), which runs `await decodeIncludedStorageRow` (`3064`, **1.3%**) -> `await decodeIncludedColumnValue` per field; `mapKnownColumnNames` accounts for **2.4%** (`433` samples) and `consumeRowInclude` **1.0%** (`175` samples).

<details>
<summary>Standalone throughput summary + Prisma/GC V8 CPU profile excerpt (`Deno 2.9.8` & `Node v26.8.2`)</summary>

```text
=== 1. Deno 2.9.8 Standalone Throughput (c=16, 4s/mode) ===
  raw-plain-pk:        ops=118731 rps=29680.7 p50=0.481ms rss=215.2MiB heapUsed=98.4MiB
  plain-pk:            ops=36946  rps=9236.0  p50=1.559ms rss=336.4MiB heapUsed=147.8MiB
  prepared-plain-pk:   ops=66422  rps=16604.1 p50=0.818ms rss=296.4MiB heapUsed=181.0MiB
  raw-include-pk:      ops=97937  rps=24479.8 p50=0.573ms rss=312.6MiB heapUsed=186.7MiB
  include-pk:          ops=22500  rps=5622.6  p50=2.526ms rss=350.0MiB heapUsed=218.5MiB
  prepared-include-pk: ops=53607  rps=13401.4 p50=1.089ms rss=302.5MiB heapUsed=183.0MiB
  raw-include-page:    ops=22238  rps=5557.3  p50=2.767ms rss=307.6MiB heapUsed=178.0MiB
  include-page:        ops=5469   rps=1365.3  p50=11.224ms rss=351.2MiB heapUsed=225.1MiB

=== 2. Node v26.8.2 Standalone Throughput (c=16, 4s/mode) ===
  raw-plain-pk:        ops=150981 rps=37741.9 p50=0.371ms rss=194.9MiB heapUsed=86.8MiB
  plain-pk:            ops=21921  rps=5479.6  p50=2.674ms rss=335.7MiB heapUsed=143.4MiB
  prepared-plain-pk:   ops=46275  rps=11567.7 p50=1.211ms rss=304.2MiB heapUsed=189.6MiB
  raw-include-pk:      ops=100927 rps=25227.6 p50=0.583ms rss=309.8MiB heapUsed=185.4MiB
  include-pk:          ops=17580  rps=4394.3  p50=3.181ms rss=376.9MiB heapUsed=89.3MiB
  prepared-include-pk: ops=33336  rps=8332.1  p50=1.645ms rss=364.8MiB heapUsed=85.7MiB
  raw-include-page:    ops=25391  rps=6345.3  p50=2.419ms rss=365.5MiB heapUsed=84.9MiB
  include-page:        ops=4302   rps=1073.5  p50=14.103ms rss=368.7MiB heapUsed=80.2MiB

--- CPU Profile: plain-pk (totalSamples: 18061) ---
   16.1% (2905)  writev  [(native):-1]
    5.5% ( 999)  (garbage collector)  [(native):-1]
    3.1% ( 567)  #installAggregateReducers  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:7978]
    1.9% ( 342)  cloneQueryConfig  [node_modules/pg/lib/utils.js:170]
    1.7% ( 305)  structuredClone  [ext:core/01_core.js:1191]
    1.2% ( 223)  activityHandle  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:2124]
    1.1% ( 196)  readWritten  [prisma8-pkg/1-framework/1-core/framework-components/dist/codec.mjs:177]
    1.0% ( 181)  streamStatementRows  [prisma8-pkg/1-framework/1-core/framework-components/dist/runtime.mjs:732]

--- CPU Profile: prepared-plain-pk (totalSamples: 17329) ---
   21.2% (3682)  writev  [(native):-1]
    6.5% (1127)  (garbage collector)  [(native):-1]
    3.6% ( 625)  cloneQueryConfig  [node_modules/pg/lib/utils.js:170]
    1.9% ( 331)  activityHandle  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:2124]
    1.5% ( 261)  readWritten  [prisma8-pkg/1-framework/1-core/framework-components/dist/codec.mjs:177]
    1.3% ( 232)  generator  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:927]
    1.2% ( 210)  streamDecodedRows  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:2275]
    0.9% ( 157)  decodeRow  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:1122]

--- CPU Profile: include-pk (totalSamples: 17500) ---
   14.5% (2544)  writev  [(native):-1]
    6.0% (1058)  (garbage collector)  [(native):-1]
    3.0% ( 524)  #installAggregateReducers  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:7978]
    2.7% ( 464)  structuredClone  [ext:core/01_core.js:1191]
    1.0% ( 175)  op_structured_clone  [(native):-1]
    1.0% ( 175)  collectParamRefs  [prisma8-pkg/2-sql-family/4-lanes/relational-core/dist/types-CEsd3U_N.mjs:1303]

--- CPU Profile: include-page (totalSamples: 18325) ---
    6.8% (1249)  (garbage collector)  [(native):-1]
    5.7% (1052)  readWritten  [prisma8-pkg/1-framework/1-core/framework-components/dist/codec.mjs:177]
    4.0% ( 736)  decodeRow  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:1122]
    2.4% ( 433)  mapKnownColumnNames  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:904]
    2.2% ( 405)  decodeIncludeAggregate  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:1035]
    2.0% ( 367)  decodeField  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:1054]
    1.8% ( 322)  decodeDate  [prisma8-pkg/3-targets/postgres/1-target/dist/codecs-CtgKDV0B.mjs:456]
    1.5% ( 284)  streamDecodedRows  [prisma8-pkg/2-sql-family/5-runtime/dist/exports-BE0h6_uW.mjs:2275]
    1.3% ( 237)  decodeIncludedStorageRow  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:3124]
    1.1% ( 203)  #installAggregateReducers  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:7978]
    1.0% ( 175)  consumeRowInclude  [prisma8-pkg/3-extensions/sql-orm-client/dist/index.mjs:3114]
```

</details>

### What did you expect to happen?

- Plain single-table PK reads and `db.prepare(...)` statements should avoid per-query `CollectionBase` aggregate reducer redefinition (`Object.defineProperty`), `structuredClone(codec.typeParams)` in AST nodes, and multi-layer async generator + per-cell `Promise.all` wrapping when codecs are synchronous, keeping throughput closer to raw `pg` and avoiding the observed end-of-mode RSS growth (`194.9–215.2 MiB` -> `335.7–376.9 MiB` in-process, and `485.3–787.2 MiB` peak app-container memory under 1-vCPU load).
- `.include()` relation decoding should reuse compiled synchronous row mappers/decoders without sequential per-field `await` loops.

### Minimal reproduction

1. Start a fresh PostgreSQL 18 `bench` database (matching the 4-CPU / 2 GiB DB container limit used above):

```sh
docker run -d --name spike-prisma8-repro-pg \
  --cpus=4.0 --memory=2g --memory-swap=2g \
  -p 5432:5432 \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=bench \
  postgres:18
```

2. `package.json` (tested resolved versions: `pg@8.23.1`, `temporal-polyfill@1.0.9`, `typescript@5.9.3`):

```json
{
  "name": "prisma8-upstream-repro",
  "private": true,
  "type": "module",
  "dependencies": {
    "@prisma/orm-postgres": "8.0.0-rc.28",
    "@prisma/orm-toolchain": "8.0.0-rc.28",
    "pg": "^8.22.0",
    "prisma": "8.0.0-rc.39",
    "temporal-polyfill": "^1.0.8"
  },
  "devDependencies": {
    "@types/pg": "^8.20.0",
    "typescript": "^5.9.3"
  }
}
```

3. `contract.prisma`:

```prisma
// use prisma-8

model User {
  id       Int    @id @default(autoincrement())
  username String(storage: varchar, length: 255)
  posts    Post[]

  @@map("users")
}

model Post {
  id        Int      @id @default(autoincrement())
  title     String(storage: varchar, length: 255)
  authorId  Int      @map("author_id")
  author    User     @relation(fields: [authorId], references: [id])
  createdAt DateTime @default(now()) @map("created_at")

  @@index([authorId], name: "posts_author_id_idx")
  @@map("posts")
}
```

4. `prisma.config.ts`:

```ts
import { defineConfig as ormConfig, postgres18, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  orm: ormConfig({
    contract: {
      path: './contract.prisma',
      requiredCapabilities: [...postgres18, ...postgresDriver],
    },
    db: {
      connection: process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@127.0.0.1:5432/bench',
    },
  }),
});
```

5. Emit contract JSON + types:

```sh
npm install
npx prisma contract emit
```

6. `repro-read-perf.ts` (self-contained; runs on Node 24+ and Deno 2.9.8 against PostgreSQL 18):

```ts
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import pg from 'pg';
import type { Contract } from './contract.d.ts';
import contractJson from './contract.json' with { type: 'json' };

type Mode =
  | 'plain-pk'
  | 'prepared-plain-pk'
  | 'include-pk'
  | 'prepared-include-pk'
  | 'include-page'
  | 'raw-plain-pk'
  | 'raw-include-pk'
  | 'raw-include-page';

function getEnv(key: string): string | undefined {
  const denoEnv = (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno?.env;
  return denoEnv?.get(key) ?? globalThis.process?.env?.[key];
}

function getArgs(): string[] {
  const denoArgs = (globalThis as { Deno?: { args?: string[] } }).Deno?.args;
  return denoArgs ?? globalThis.process?.argv?.slice(2) ?? [];
}

function parseFlag(args: string[], name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function memMb() {
  const p = globalThis.process?.memoryUsage?.();
  if (p) {
    return {
      rssMiB: Number((p.rss / (1024 * 1024)).toFixed(1)),
      heapUsedMiB: Number((p.heapUsed / (1024 * 1024)).toFixed(1)),
      heapTotalMiB: Number((p.heapTotal / (1024 * 1024)).toFixed(1)),
    };
  }
  const d = (globalThis as { Deno?: { memoryUsage(): { rss: number; heapUsed: number; heapTotal: number } } }).Deno?.memoryUsage();
  return d
    ? {
        rssMiB: Number((d.rss / (1024 * 1024)).toFixed(1)),
        heapUsedMiB: Number((d.heapUsed / (1024 * 1024)).toFixed(1)),
        heapTotalMiB: Number((d.heapTotal / (1024 * 1024)).toFixed(1)),
      }
    : { rssMiB: 0, heapUsedMiB: 0, heapTotalMiB: 0 };
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(3));
}

async function seedIfNeeded(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "users" (
      "id" SERIAL PRIMARY KEY,
      "username" VARCHAR(255) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "posts" (
      "id" SERIAL PRIMARY KEY,
      "title" VARCHAR(255) NOT NULL,
      "author_id" INTEGER NOT NULL REFERENCES "users"("id"),
      "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS "posts_author_id_idx" ON "posts" ("author_id");
  `);
  const { rows } = await pool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM "posts"');
  if (Number(rows[0]?.cnt ?? 0) >= 1000) return;
  await pool.query(`
    INSERT INTO "users" ("id", "username")
    SELECT g, 'user' || g FROM generate_series(1, 10) AS g
    ON CONFLICT ("id") DO NOTHING;
    INSERT INTO "posts" ("id", "title", "author_id")
    SELECT g, 'Post ' || g, ((g - 1) % 10) + 1 FROM generate_series(1, 1000) AS g
    ON CONFLICT ("id") DO NOTHING;
    SELECT setval(pg_get_serial_sequence('users', 'id'), 10, true);
    SELECT setval(pg_get_serial_sequence('posts', 'id'), 1000, true);
  `);
}

async function bench(
  name: Mode,
  concurrency: number,
  durationMs: number,
  fn: (worker: number, iter: number) => Promise<void>,
) {
  for (let i = 0; i < 100; i++) await fn(0, i);

  const latencies: number[] = [];
  let count = 0;
  const tStart = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, w) => {
      let iter = 0;
      while (performance.now() - tStart < durationMs) {
        const t0 = performance.now();
        await fn(w, iter++);
        latencies.push(performance.now() - t0);
        count++;
      }
    }),
  );
  const elapsedSec = (performance.now() - tStart) / 1000;
  latencies.sort((a, b) => a - b);
  return {
    mode: name,
    concurrency,
    ops: count,
    rps: Number((count / elapsedSec).toFixed(1)),
    p50Ms: pct(latencies, 50),
    p95Ms: pct(latencies, 95),
    p99Ms: pct(latencies, 99),
    ...memMb(),
  };
}

async function main(): Promise<void> {
  const args = getArgs();
  const modeArg = parseFlag(args, 'mode', 'all');
  const concurrency = Number(parseFlag(args, 'concurrency', '16'));
  const durationMs = Number(parseFlag(args, 'duration-ms', '4000'));
  const url = getEnv('DATABASE_URL') ?? 'postgresql://postgres:postgres@127.0.0.1:5432/bench';

  const pool = new pg.Pool({ connectionString: url, max: 20 });
  await seedIfNeeded(pool);

  const contract = contractFromJson<Contract>(contractJson);
  const db = postgres({
    contract,
    url,
    poolOptions: { max: 20, connectionTimeoutMillis: 20_000, idleTimeoutMillis: 30_000 },
  });

  const psPlainPk = await db.prepare({ id: 'pg/int4@1' }, (p) =>
    db.orm.public.Post.where((r) => r.id.eq(p.id)).prepared.first()
  );
  const psIncludePk = await db.prepare({ id: 'pg/int4@1' }, (p) =>
    db.orm.public.Post.where((r) => r.id.eq(p.id)).include('author').prepared.first()
  );

  const runners: Record<Mode, (w: number, iter: number) => Promise<void>> = {
    'plain-pk': async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const row = await db.orm.public.Post.where({ id }).first();
      if (!row || row.id !== id) throw new Error(`unexpected row ${id}`);
    },
    'prepared-plain-pk': async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const row = await psPlainPk.query(db.runtime(), { id });
      if (!row || row.id !== id) throw new Error(`unexpected prepared row ${id}`);
    },
    'include-pk': async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const row = await db.orm.public.Post.where({ id }).include('author').first();
      if (!row || !row.author?.username) throw new Error(`unexpected include row ${id}`);
    },
    'prepared-include-pk': async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const row = await psIncludePk.query(db.runtime(), { id });
      if (!row || !row.author?.username) throw new Error(`unexpected prepared include row ${id}`);
    },
    'include-page': async (_w, iter) => {
      const offset = (iter % 5) * 50;
      const [agg, rows] = await Promise.all([
        db.orm.public.Post.aggregate((a) => ({ count: a.count() })),
        db.orm.public.Post
          .include('author')
          .orderBy((p) => p.id.desc())
          .offset(offset)
          .limit(50)
          .all(),
      ]);
      if (agg.count < 1000 || rows.length !== 50 || !rows[0]?.author?.username) {
        throw new Error(`unexpected page result`);
      }
    },
    'raw-plain-pk': async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const { rows } = await pool.query(
        'SELECT "id", "title", "author_id", "created_at" FROM "posts" WHERE "id" = $1 LIMIT 1',
        [id],
      );
      if (rows.length !== 1) throw new Error(`unexpected raw pk ${id}`);
    },
    'raw-include-pk': async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const { rows } = await pool.query(
        `SELECT p."id", p."title", p."author_id", p."created_at", u."id" AS "a_id", u."username" AS "a_username"
         FROM "posts" p JOIN "users" u ON u."id" = p."author_id"
         WHERE p."id" = $1 LIMIT 1`,
        [id],
      );
      if (rows.length !== 1) throw new Error(`unexpected raw include pk ${id}`);
    },
    'raw-include-page': async (_w, iter) => {
      const offset = (iter % 5) * 50;
      const [cRes, rRes] = await Promise.all([
        pool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM "posts"'),
        pool.query(
          `SELECT p."id", p."title", p."author_id", p."created_at", u."id" AS "a_id", u."username" AS "a_username"
           FROM "posts" p JOIN "users" u ON u."id" = p."author_id"
           ORDER BY p."id" DESC LIMIT 50 OFFSET $1`,
          [offset],
        ),
      ]);
      if (Number(cRes.rows[0]?.cnt ?? 0) < 1000 || rRes.rows.length !== 50) {
        throw new Error(`unexpected raw page`);
      }
    },
  };

  const modes: Mode[] = modeArg === 'all'
    ? [
        'raw-plain-pk',
        'plain-pk',
        'prepared-plain-pk',
        'raw-include-pk',
        'include-pk',
        'prepared-include-pk',
        'raw-include-page',
        'include-page',
      ]
    : (modeArg.split(',') as Mode[]);

  const results = [];
  for (const m of modes) {
    results.push(await bench(m, concurrency, durationMs, runners[m]));
  }
  console.log(JSON.stringify({ runtime: getEnv('RUNTIME_LABEL') ?? 'unknown', results }, null, 2));

  await db.close();
  await pool.end();
}

await main();
```

Run against PostgreSQL 18:

```sh
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/bench \
  node --experimental-strip-types repro-read-perf.ts --mode=all --concurrency=16 --duration-ms=4000

DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/bench \
  deno run -A repro-read-perf.ts --mode=all --concurrency=16 --duration-ms=4000
```

### Environment

- **OS:** Linux `6.18.34+` (`x86_64`)
- **CPU:** AMD Ryzen 7 255 (16 logical CPUs; `postgres:18` pinned to 4 CPUs / 2 GiB RAM)
- **Node:** `v26.8.2`
- **Deno:** `2.9.8` (`v8 15.0.245.2-rusty`, `typescript 6.0.3`)
- **Database:** Docker `postgres:18`

### Additional context

- Complementary to `prisma/orm#30928` (toolchain/bundle size) and distinct from `prisma/orm#31161` / PR `#31162` (chained `.include()` type-checking scaling — this reproduction measures runtime execution and memory using at most a single `.include('author')`).
- On cold client startup in the reproduction script, `CONTRACT.SIGNATURE_MISSING` logs once via `ensureSignatureChecked()`; warmup of 100 iterations completes before timed measurements begin.
