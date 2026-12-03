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
  // Warmup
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
