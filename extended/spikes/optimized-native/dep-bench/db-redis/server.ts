import { Redis as Redis5 } from 'ioredis-5';
import Redis6 from 'ioredis-6';
import pg from 'pg';
import postgres4 from 'postgres-4';
import postgres3 from 'postgres-3';

const JSON_CT = { 'content-type': 'application/json' } as const;
function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}

const mode = Deno.env.get('DB_BENCH_MODE') ?? 'pg8';
const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
const redisUrl = Deno.env.get('REDIS_URL') ?? 'redis://redis:6379';
const dbUrl = Deno.env.get('DATABASE_URL') ?? 'postgres://postgres:postgres@postgres:5432/chirper';
const poolSize = Number.parseInt(Deno.env.get('DB_MAX_CONNECTIONS') ?? '20', 10);

const SEED_AUTHOR_COUNT = 10;
const SEED_CHIRP_COUNT = 1000;

function deterministicAttributes(seq: number, source: string) {
  const cats = ['tech', 'news', 'ops', 'rust'];
  return { category: cats[seq % cats.length], priority: (seq % 5) + 1, source };
}

function normalizeAttrs(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') return JSON.parse(v);
  return (v ?? {}) as Record<string, unknown>;
}

function normalizeTs(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? '');
}

// ---------- Redis modes (ioredis 5 vs 6) ----------
if (mode === 'redis-5' || mode === 'redis-6') {
  const redis = mode === 'redis-6'
    ? new (Redis6 as unknown as typeof Redis5)(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    })
    : new Redis5(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
  await redis.set('bench:k1', JSON.stringify({ id: 1, text: 'hello world', count: 42 }));
  const luaSha = await redis.script(
    'LOAD',
    `local cur = redis.call('INCR', KEYS[1]); if cur == 1 then redis.call('PEXPIRE', KEYS[1], 60000) end; return cur`,
  ) as string;
  let seq = 0;

  Deno.serve({ port, hostname: '0.0.0.0' }, async (req) => {
    const url = req.url;
    const pStart = url.indexOf('/', 8);
    const q = url.indexOf('?', pStart);
    const path = q === -1 ? url.slice(pStart) : url.slice(pStart, q);

    if (path === '/up') return jsonResp({ ok: true, mode });
    if (path === '/redis/get') {
      const val = await redis.get('bench:k1');
      return jsonResp({ ok: true, len: val?.length ?? 0 });
    }
    if (path === '/redis/pipe16') {
      const pipe = redis.pipeline();
      for (let i = 0; i < 16; i++) pipe.get('bench:k1');
      const res = await pipe.exec();
      return jsonResp({ ok: true, n: res?.length ?? 0 });
    }
    if (path === '/redis/lua') {
      const n = await redis.evalsha(luaSha, 1, `bench:rl:${(++seq) % 64}`);
      return jsonResp({ ok: true, n });
    }
    return jsonResp({ error: 'NOT_FOUND' }, 404);
  });
} else {
  // ---------- Postgres S9 modes ----------
  type S9Repo = {
    seed(): Promise<void>;
    getPk(id: number): Promise<unknown | null>;
    getPage(page: number, perPage: number): Promise<unknown>;
    findJsonb(cat: string, minPrio: number, limit: number): Promise<unknown>;
    bulkInsert(count: number): Promise<number>;
    lockIncrement(id: number): Promise<unknown | null>;
  };

  let bulkSeq = 0;
  function nextBulkBatch(count: number) {
    const texts = new Array<string>(count);
    const authorIds = new Array<number>(count);
    const attrs = new Array<string>(count);
    for (let i = 0; i < count; i++) {
      const s = ++bulkSeq;
      texts[i] = `Bulk chirp ${s}`;
      authorIds[i] = (i % SEED_AUTHOR_COUNT) + 1;
      attrs[i] = JSON.stringify(deterministicAttributes(s, 'bulk'));
    }
    return { texts, authorIds, attrs };
  }

  let repo: S9Repo;
  if (mode === 'pg8') {
    const pool = new pg.Pool({ connectionString: dbUrl, max: poolSize });
    const mapRow = (row: Record<string, unknown>) => ({
      id: Number(row.id),
      text: row.text,
      author_id: Number(row.author_id),
      attributes: normalizeAttrs(row.attributes),
      counter: Number(row.counter),
      created_at: normalizeTs(row.created_at),
      author: { id: Number(row.author_ref_id), username: row.author_username },
    });
    repo = {
      async seed() {
        await pool.query(`
          DROP TABLE IF EXISTS "chirps";
          DROP TABLE IF EXISTS "authors";
          CREATE TABLE "authors" ("id" SERIAL PRIMARY KEY, "username" TEXT NOT NULL);
          CREATE TABLE "chirps" (
            "id" SERIAL PRIMARY KEY,
            "text" TEXT NOT NULL,
            "author_id" INT NOT NULL REFERENCES "authors"("id"),
            "attributes" JSONB NOT NULL DEFAULT '{}'::jsonb,
            "counter" INT NOT NULL DEFAULT 0,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE INDEX "idx_chirps_attrs" ON "chirps" USING GIN ("attributes");
        `);
        for (let a = 1; a <= SEED_AUTHOR_COUNT; a++) {
          await pool.query('INSERT INTO "authors" ("username") VALUES ($1)', [`author${a}`]);
        }
        const texts: string[] = [];
        const aids: number[] = [];
        const attrs: string[] = [];
        for (let i = 1; i <= SEED_CHIRP_COUNT; i++) {
          texts.push(`Seed chirp ${i}`);
          aids.push(((i - 1) % SEED_AUTHOR_COUNT) + 1);
          attrs.push(JSON.stringify(deterministicAttributes(i, 'seed')));
        }
        await pool.query(
          'INSERT INTO "chirps" ("text", "author_id", "attributes", "counter") SELECT t, a, attr::jsonb, 0 FROM unnest($1::text[], $2::int[], $3::text[]) AS v(t, a, attr)',
          [texts, aids, attrs],
        );
      },
      async getPk(id) {
        const res = await pool.query(
          `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at, a.id AS author_ref_id, a.username AS author_username
           FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id WHERE c.id = $1`,
          [id],
        );
        return res.rows.length ? mapRow(res.rows[0]) : null;
      },
      async getPage(page, perPage) {
        const offset = (page - 1) * perPage;
        const [cr, rr] = await Promise.all([
          pool.query('SELECT COUNT(*) AS count FROM "chirps"'),
          pool.query(
            `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at, a.id AS author_ref_id, a.username AS author_username
             FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id ORDER BY c.id DESC LIMIT $1 OFFSET $2`,
            [perPage, offset],
          ),
        ]);
        return { items: rr.rows.map(mapRow), count: Number(cr.rows[0].count), page };
      },
      async findJsonb(cat, minPrio, limit) {
        const rr = await pool.query(
          `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at, a.id AS author_ref_id, a.username AS author_username
           FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
           WHERE c.attributes @> jsonb_build_object('category', $1::text)
             AND COALESCE((c.attributes->>'priority')::int, 0) >= $2
           ORDER BY c.id DESC LIMIT $3`,
          [cat, minPrio, limit],
        );
        const items = rr.rows.map(mapRow);
        return { items, count: items.length };
      },
      async bulkInsert(count) {
        const { texts, authorIds, attrs } = nextBulkBatch(count);
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
             SELECT t, a, attr::jsonb, 0 FROM unnest($1::text[], $2::int[], $3::text[]) AS v(t, a, attr)`,
            [texts, authorIds, attrs],
          );
          await client.query('COMMIT');
          return count;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
      async lockIncrement(id) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const locked = await client.query('SELECT "id", "counter" FROM "chirps" WHERE "id" = $1 FOR UPDATE', [id]);
          if (!locked.rows.length) {
            await client.query('ROLLBACK');
            return null;
          }
          const nextCounter = Number(locked.rows[0].counter) + 1;
          await client.query('UPDATE "chirps" SET "counter" = $1 WHERE "id" = $2', [nextCounter, id]);
          await client.query('COMMIT');
          return { id, counter: nextCounter };
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
    };
  } else if (mode === 'postgres4' || mode === 'postgres3') {
    const sqlFn = mode === 'postgres4' ? postgres4 : postgres3;
    // deno-lint-ignore no-explicit-any
    const sql: any = (sqlFn as any)(dbUrl, { max: poolSize, prepare: true });
    const mapRow = (row: Record<string, unknown>) => ({
      id: Number(row.id),
      text: row.text,
      author_id: Number(row.author_id),
      attributes: normalizeAttrs(row.attributes),
      counter: Number(row.counter),
      created_at: normalizeTs(row.created_at),
      author: { id: Number(row.author_ref_id), username: row.author_username },
    });
    repo = {
      async seed() {
        await sql`DROP TABLE IF EXISTS "chirps"`;
        await sql`DROP TABLE IF EXISTS "authors"`;
        await sql`CREATE TABLE "authors" ("id" SERIAL PRIMARY KEY, "username" TEXT NOT NULL)`;
        await sql`CREATE TABLE "chirps" (
          "id" SERIAL PRIMARY KEY,
          "text" TEXT NOT NULL,
          "author_id" INT NOT NULL REFERENCES "authors"("id"),
          "attributes" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "counter" INT NOT NULL DEFAULT 0,
          "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`;
        await sql`CREATE INDEX "idx_chirps_attrs" ON "chirps" USING GIN ("attributes")`;
        for (let a = 1; a <= SEED_AUTHOR_COUNT; a++) {
          await sql`INSERT INTO "authors" ("username") VALUES (${`author${a}`})`;
        }
        const texts: string[] = [];
        const aids: number[] = [];
        const attrs: string[] = [];
        for (let i = 1; i <= SEED_CHIRP_COUNT; i++) {
          texts.push(`Seed chirp ${i}`);
          aids.push(((i - 1) % SEED_AUTHOR_COUNT) + 1);
          attrs.push(JSON.stringify(deterministicAttributes(i, 'seed')));
        }
        await sql`INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
                  SELECT t, a, attr::jsonb, 0 FROM unnest(${texts}::text[], ${aids}::int[], ${attrs}::text[]) AS v(t, a, attr)`;
      },
      async getPk(id) {
        const rows = await sql`
          SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                 a.id AS author_ref_id, a.username AS author_username
          FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id WHERE c.id = ${id}`;
        return rows.length ? mapRow(rows[0]) : null;
      },
      async getPage(page, perPage) {
        const offset = (page - 1) * perPage;
        const [cr, rr] = await Promise.all([
          sql`SELECT COUNT(*) AS count FROM "chirps"`,
          sql`SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                     a.id AS author_ref_id, a.username AS author_username
              FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
              ORDER BY c.id DESC LIMIT ${perPage} OFFSET ${offset}`,
        ]);
        return { items: rr.map(mapRow), count: Number(cr[0].count), page };
      },
      async findJsonb(cat, minPrio, limit) {
        const rr = await sql`
          SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                 a.id AS author_ref_id, a.username AS author_username
          FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
          WHERE c.attributes @> jsonb_build_object('category', ${cat}::text)
            AND COALESCE((c.attributes->>'priority')::int, 0) >= ${minPrio}
          ORDER BY c.id DESC LIMIT ${limit}`;
        const items = rr.map(mapRow);
        return { items, count: items.length };
      },
      async bulkInsert(count) {
        const { texts, authorIds, attrs } = nextBulkBatch(count);
        await sql.begin(async (tx: typeof sql) => {
          await tx`INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
                   SELECT t, a, attr::jsonb, 0 FROM unnest(${texts}::text[], ${authorIds}::int[], ${attrs}::text[]) AS v(t, a, attr)`;
        });
        return count;
      },
      async lockIncrement(id) {
        return await sql.begin(async (tx: typeof sql) => {
          const locked = await tx`SELECT "id", "counter" FROM "chirps" WHERE "id" = ${id} FOR UPDATE`;
          if (!locked.length) return null;
          const nextCounter = Number(locked[0].counter) + 1;
          await tx`UPDATE "chirps" SET "counter" = ${nextCounter} WHERE "id" = ${id}`;
          return { id, counter: nextCounter };
        });
      },
    };
  } else {
    // Rust FFI native tokio-postgres pool!
    const lib = Deno.dlopen('/app/libspike_native.so', {
      pg_pool_init: { parameters: ['buffer', 'usize', 'usize'], result: 'i32' },
      pg_get_pk: { parameters: ['i32', 'buffer', 'usize'], result: 'i64', nonblocking: true },
      pg_get_page: { parameters: ['i32', 'i32', 'buffer', 'usize'], result: 'i64', nonblocking: true },
      pg_find_jsonb: { parameters: ['buffer', 'usize', 'i32', 'i32', 'buffer', 'usize'], result: 'i64', nonblocking: true },
      pg_bulk_insert: { parameters: ['i32'], result: 'i32', nonblocking: true },
      pg_lock_increment: { parameters: ['i32', 'buffer', 'usize'], result: 'i64', nonblocking: true },
    });
    const enc = new TextEncoder();
    const urlBytes = enc.encode(dbUrl);
    const initRc = lib.symbols.pg_pool_init(urlBytes, BigInt(urlBytes.length), BigInt(poolSize));
    if (initRc !== 0) throw new Error(`pg_pool_init failed: ${initRc}`);

    const callOut = async (fn: (buf: Uint8Array) => Promise<bigint>): Promise<Uint8Array | null> => {
      let cap = 256 * 1024;
      let buf = new Uint8Array(cap);
      let n = Number(await fn(buf));
      if (n < -1000) {
        cap = (-n - 1000) + 1024;
        buf = new Uint8Array(cap);
        n = Number(await fn(buf));
      }
      if (n === 0) return null;
      if (n < 0) throw new Error(`FFI pg error: ${n}`);
      return buf.subarray(0, n);
    };

    repo = {
      async seed() {
        // Seed is handled cleanly before starting server or via pg8 mode; noop here
      },
      async getPk(id) {
        return await callOut((b) => lib.symbols.pg_get_pk(id, b, BigInt(b.byteLength)));
      },
      async getPage(page, perPage) {
        return await callOut((b) => lib.symbols.pg_get_page(page, perPage, b, BigInt(b.byteLength)));
      },
      async findJsonb(cat, minPrio, limit) {
        const catBytes = enc.encode(cat);
        return await callOut((b) =>
          lib.symbols.pg_find_jsonb(catBytes, BigInt(catBytes.length), minPrio, limit, b, BigInt(b.byteLength))
        );
      },
      async bulkInsert(count) {
        const rc = await lib.symbols.pg_bulk_insert(count);
        if (rc < 0) throw new Error(`pg_bulk_insert failed: ${rc}`);
        return rc;
      },
      async lockIncrement(id) {
        return await callOut((b) => lib.symbols.pg_lock_increment(id, b, BigInt(b.byteLength)));
      },
    };
  }

  if (Deno.args[0] === 'seed') {
    await repo.seed();
    console.log('Seeded PG S9 tables');
    Deno.exit(0);
  }

  Deno.serve({ port, hostname: '0.0.0.0' }, async (req) => {
    const url = req.url;
    const pStart = url.indexOf('/', 8);
    const q = url.indexOf('?', pStart);
    const path = q === -1 ? url.slice(pStart) : url.slice(pStart, q);
    const query = q === -1 ? '' : url.slice(q + 1);

    if (req.method === 'GET' && path === '/up') return jsonResp({ ok: true, mode });

    if (req.method === 'GET' && path.startsWith('/orm/pk/')) {
      const id = Number(path.slice('/orm/pk/'.length));
      if (!Number.isInteger(id) || id < 1) return jsonResp({ error: 'not_found' }, 404);
      const res = await repo.getPk(id);
      if (res === null) return jsonResp({ error: 'not_found' }, 404);
      return res instanceof Uint8Array
        ? new Response(res as BodyInit, { status: 200, headers: JSON_CT })
        : jsonResp(res);
    }

    if (req.method === 'GET' && path === '/orm/page') {
      const m = /(?:^|&)page=(\d+)/.exec(query);
      const page = m ? Math.max(1, Number(m[1])) : 1;
      const res = await repo.getPage(page, 50);
      return res instanceof Uint8Array
        ? new Response(res as BodyInit, { status: 200, headers: JSON_CT })
        : jsonResp(res);
    }

    if (req.method === 'GET' && path === '/orm/jsonb') {
      const mc = /(?:^|&)category=([^&]+)/.exec(query);
      const mp = /(?:^|&)minPriority=(\d+)/.exec(query);
      const cat = mc ? decodeURIComponent(mc[1]) : 'tech';
      const minP = mp ? Number(mp[1]) : 1;
      const res = await repo.findJsonb(cat, minP, 50);
      return res instanceof Uint8Array
        ? new Response(res as BodyInit, { status: 200, headers: JSON_CT })
        : jsonResp(res);
    }

    if (req.method === 'POST' && path === '/orm/bulk') {
      let count = 100;
      try {
        const body = await req.json() as { count?: number };
        if (Number.isInteger(body?.count) && body.count! >= 1) count = body.count!;
      } catch { /* default 100 */ }
      const inserted = await repo.bulkInsert(count);
      return jsonResp({ inserted }, 201);
    }

    if (req.method === 'POST' && path.startsWith('/orm/lock/')) {
      const id = Number(path.slice('/orm/lock/'.length));
      if (!Number.isInteger(id) || id < 1) return jsonResp({ error: 'not_found' }, 404);
      const res = await repo.lockIncrement(id);
      if (res === null) return jsonResp({ error: 'not_found' }, 404);
      return res instanceof Uint8Array
        ? new Response(res as BodyInit, { status: 200, headers: JSON_CT })
        : jsonResp(res);
    }

    return jsonResp({ error: 'NOT_FOUND' }, 404);
  });
}
