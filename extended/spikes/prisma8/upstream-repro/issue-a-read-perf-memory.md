<!-- Proposed Title: Performance & memory overhead in SQL runtime read path (1.75x-6.13x slower than pg, 2.74x peak memory on PostgreSQL 18) -->

### Package and version

- `@prisma/orm-postgres@8.0.0-rc.28` (isolated workload baselines also observed on `8.0.0-rc.27`)
- `@prisma/orm-family-sql@8.0.0-rc.28`
- `@prisma/orm-framework@8.0.0-rc.28`
- `@prisma/orm-target-postgres@8.0.0-rc.28`
- `prisma@8.0.0-rc.39`
- `pg@8.23.1`

### What happened?

Read queries through `@prisma/orm-postgres` incur large per-query CPU overhead and heap/RSS inflation compared to using `pg.Pool` directly on PostgreSQL 18, on **both** plain single-table primary-key lookups (no `.include()`) and relation `.include()` queries. Even precompiled `db.prepare(...)` statements remain `1.75x-2.66x` slower than `pg.Pool`.

#### 1. Standalone minimal 2-table reproduction (`8.0.0-rc.28`, c=16, 4s per mode)

Comparing `db.orm.public.Post...` and `db.prepare(...)` against `pg.Pool` on identical `users` (10 rows) / `posts` (1,000 rows) tables:

**Node `v24.20.0` (`node --experimental-strip-types`):**

| Mode | Ops (4s) | RPS | vs raw `pg` | p50 (ms) | p95 (ms) | p99 (ms) | RSS (MiB) | Heap used (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `raw-plain-pk` | 86,761 | 21,687.5 | 1.00x | 0.644 | 1.528 | 2.181 | 186.5 | 68.5 |
| `plain-pk` | 17,839 | 4,459.2 | **4.86x slower** | 3.110 | 6.630 | 9.518 | 343.5 | 134.0 |
| `prepared-plain-pk` | 32,577 | 8,143.2 | **2.66x slower** | 1.762 | 3.646 | 5.026 | 409.4 | 101.5 |
| `raw-include-pk` | 67,798 | 16,948.5 | 1.00x | 0.795 | 1.915 | 3.028 | 412.2 | 132.8 |
| `include-pk` | 12,054 | 3,012.6 | **5.63x slower** | 4.533 | 9.713 | 12.856 | 418.6 | 130.0 |
| `prepared-include-pk` | 26,880 | 6,714.8 | **2.52x slower** | 2.143 | 4.365 | 5.885 | 421.8 | 227.2 |
| `raw-include-page` (50 rows + count) | 23,378 | 5,841.8 | 1.00x | 2.587 | 4.650 | 5.676 | 422.6 | 243.2 |
| `include-page` (50 rows + count) | 3,821 | 952.8 | **6.13x slower** | 15.460 | 24.619 | 31.397 | 435.9 | 220.3 |

**Deno `2.9.8`:**

| Mode | Ops (4s) | RPS | vs raw `pg` | p50 (ms) | p95 (ms) | p99 (ms) | RSS (MiB) | Heap used (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `raw-plain-pk` | 104,694 | 26,172.2 | 1.00x | 0.517 | 1.195 | 1.836 | 206.0 | 102.9 |
| `plain-pk` | 28,706 | 7,175.1 | **3.65x slower** | 2.032 | 3.925 | 6.097 | 335.5 | 87.5 |
| `prepared-plain-pk` | 59,710 | 14,927.1 | **1.75x slower** | 0.893 | 2.263 | 3.196 | 341.1 | 234.1 |
| `raw-include-pk` | 93,151 | 23,283.6 | 1.00x | 0.624 | 1.191 | 1.701 | 344.6 | 81.9 |
| `include-pk` | 21,505 | 5,375.6 | **4.33x slower** | 2.625 | 5.409 | 7.587 | 346.8 | 88.3 |
| `prepared-include-pk` | 47,120 | 11,770.6 | **1.98x slower** | 1.220 | 2.628 | 3.560 | 302.6 | 177.3 |
| `raw-include-page` (50 rows + count) | 16,881 | 4,218.1 | 1.00x | 3.521 | 6.911 | 10.044 | 306.5 | 174.1 |
| `include-page` (50 rows + count) | 4,896 | 1,222.7 | **3.45x slower** | 12.162 | 19.055 | 22.551 | 343.9 | 216.6 |

In separate-container 1-vCPU PostgreSQL 18 service runs (evaluated on `8.0.0-rc.27` vs Prisma 7 and raw `pg`), read throughput dropped `2.35x-3.32x` across workloads (e.g., PK lookup at `2,225.76` RPS vs `7,397.57` RPS on Prisma 7 and `9,245.39` RPS on raw `pg`), 1-vCPU mixed-load ceiling saturated at `323.8` RPS vs `919.9` RPS on Prisma 7 (`2.84x` lower), and isolated peak RSS reached `485.3 MiB` vs `177.0 MiB` (`2.74x` higher; `787.2` vs `656.4 MiB` under mixed HTTP+DB saturation).

#### 2. Verified V8 CPU profile hotspots (`deno run --cpu-prof --cpu-prof-interval=250`, 5s per mode)

1. **Unprepared fluent collection / AST rebuild (`plain-pk` 18,296 samples; `include-pk` 16,840 samples):**
   - `CollectionBase` constructor calls `this.#installAggregateReducers()` (`@prisma/orm-family-sql/dist/orm-client.mjs:7802, 7809-7819`), invoking `Object.defineProperty` per aggregate reducer on every `#cloneSelf` call (`where()`, `include()`, `orderBy()`, `limit()`, `offset()` at `7844, 8429-8448`). `#installAggregateReducers` alone accounts for **2.9%** self-time (`525` samples) in `plain-pk` and **2.6%** (`431` samples) in `include-pk`.
   - Every query AST (`ProjectionItem`, `CodecJsonValueProjection`) constructs `frozenCodecRef(codec)` (`@prisma/orm-family-sql/dist/types-CEsd3U_N-B6bWK-pT.mjs:14-22, 1058`; `ast-D-lmxKEE.mjs:95`), calling `structuredClone(codec.typeParams)` and deep-freezing. `structuredClone` accounts for **1.7%** self-time (`315` samples) in `plain-pk` and **2.5%** (`427` samples) in `include-pk` (absent from top frames in `prepared-plain-pk`).
   - Query preparation walks params via `collectParamRefs` (`types-CEsd3U_N-B6bWK-pT.mjs:1302`, **1.2%** in `include-pk`), compiles/lowers the plan (`@prisma/orm-family-sql/dist/exports-BE0h6_uW-BNNLkCqK.mjs:2273-2281`), and rebuilds `buildDecodeContext` (`exports-BE0h6_uW-BNNLkCqK.mjs:950-978, 2299`) with `canonicalizeJson` cache-key sorting (`@prisma/orm-framework/dist/canonicalize-json-ZPawceQR-Dua1VNEB.mjs:14`, **0.8%** in `include-pk`).

2. **Per-query execution, generator wrapping, and async cell decoding (hits ALL queries including `db.prepare` — `prepared-plain-pk` 17,930 samples):**
   - `first()` routes through `runOrmCall` -> `startOrmCall` -> `activityHandle` (`orm-client.mjs:962-996, 8163-8167`; `exports-BE0h6_uW-BNNLkCqK.mjs:2066-2122`: **1.9%** in `prepared-plain-pk`, **1.1%** in `plain-pk`), `ClientActivityRunImpl` (`@prisma/orm-framework/dist/runtime-BlY0wJT6.mjs:436`, **0.8%**), `streamStatementRows` (`runtime-BlY0wJT6.mjs:719`, **0.9%** in `plain-pk`), and nested `AsyncIterableResult` / `async function*` wrappers (`exports-BE0h6_uW-BNNLkCqK.mjs:2217-2239, 2288`; `runtime-BlY0wJT6.mjs:378`: ~**2.7%** across `streamDecodedRows` + `generator` frames in `prepared-plain-pk`).
   - `decodeRow` (`exports-BE0h6_uW-BNNLkCqK.mjs:1092-1123`) allocates a `tasks` array per row, spreads `rowCtx` into `cellCtx` inside `async function decodeField` (`1024-1062`), awaits `codec.fromWire(...)` per column, and awaits `Promise.all(tasks)` on every row — even when codecs are purely synchronous (**3.6%** `decodeRow` + **1.6%** `decodeField` + **1.6%** `streamDecodedRows` = **6.8%** self-time on 50-row `include-page`).
   - Timestamp decoding runs `PgTimestamptzDateCodec.fromWire` -> `decodeDate` (`@prisma/orm-target-postgres/dist/codecs-CtgKDV0B-DvqaOk-6.mjs:448-468`, **1.8%** in `include-page`) -> `storedInstant` -> `pgTimestamptzStoredText` -> regex parser `readWritten` (`@prisma/orm-framework/dist/codec-gdqh7jfs.mjs:172`, **5.4%** self-time / `933` samples in `include-page`, **1.4%** in `prepared-plain-pk`, **1.0%** in `plain-pk`).
   - Garbage collection accounts for **5.3%-6.4%** of total V8 CPU samples across all four profiled ORM modes.

3. **Relation `.include()` payload decoding (`include-page` 17,280 samples):**
   - `consumeIncludeRows` (`orm-client.mjs:2980-2997`) materializes `await rows.toArray()`, maps columns (`mapKnownColumnNames` at `885`: **2.4%**), and runs a sequential `await decodeIncludePayload(...)` loop per parent row (`2993`).
   - `decodeIncludePayload` (`3037-3150`) runs `decodeIncludeAggregate` (`exports-BE0h6_uW-BNNLkCqK.mjs:1005`: **2.4%**), then `await decodeIncludedStorageRow` (`3071`) -> `await decodeIncludedColumnValue` (`3123`: **1.1%**) sequentially per field (prepared `.include()` via `createPreparedIncludedRowDecoder` at `2892-2926` still awaits `operation.decode` per field in a `for` loop).

### What did you expect to happen?

- Plain single-table PK reads and especially `db.prepare(...)` statements should avoid per-query `Collection` reducer redefinition (`Object.defineProperty`), `structuredClone` inside AST codec refs, and multi-layer async generator + per-cell `Promise.all` wrapping when codecs are synchronous, keeping overhead closer to raw `pg` and avoiding multi-hundred-MiB GC churn.
- `include()` relation decoding should reuse compiled row mappers/decoders without sequential per-field `await` loops on synchronous codecs.

### Minimal reproduction

1. `package.json`:

```json
{
  "name": "prisma8-upstream-repro",
  "private": true,
  "type": "module",
  "dependencies": {
    "@prisma/orm-postgres": "8.0.0-rc.28",
    "@prisma/orm-toolchain": "8.0.0-rc.28",
    "pg": "^8.22.0",
    "prisma": "8.0.0-rc.39"
  }
}
```

2. `contract.prisma`:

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

3. `prisma.config.ts`:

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

4. Emit contract JSON + types:

```sh
npm install
npx prisma contract emit
```

5. `repro-read-perf.ts` (self-contained; runs identically on Node 24+ and Deno 2.9.8 against PostgreSQL 18):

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
- **Node:** `v24.20.0`
- **Deno:** `2.9.8` (`v8 15.0.245.2-rusty`, `typescript 6.0.3`)
- **Database:** Docker `postgres:18`

### Additional context

- Complementary to `prisma/orm#30928` (toolchain/bundle bloat). This issue tracks **runtime** query execution, async row/field decoding, and memory overhead on both plain reads and `.include()` reads.
- On cold client startup in the reproduction script, `CONTRACT.SIGNATURE_MISSING` logs once via `ensureSignatureChecked()`; warmup of 100 iterations completes before timed measurements begin.
