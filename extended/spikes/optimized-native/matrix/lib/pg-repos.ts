import pg from 'pg';
import postgres from 'postgres';
import type { openNativeLib } from './ffi-wrapper.ts';

export interface ChirpAuthor {
  id: number;
  username: string;
}

export interface ChirpDto {
  id: number;
  text: string;
  author_id: number;
  attributes: Record<string, unknown>;
  counter: number;
  created_at: string;
  author: ChirpAuthor;
}

export interface PageResult {
  items: ChirpDto[];
  count: number;
  page: number;
}

export interface JsonbResult {
  items: ChirpDto[];
  count: number;
}

export interface LockResult {
  id: number;
  counter: number;
}

export interface S9RepoAdapter {
  getPkJson(id: number): Promise<Uint8Array | string | null>;
  getPageJson(page: number, perPage?: number): Promise<Uint8Array | string>;
  findJsonbJson(category: string, minPriority: number, limit?: number): Promise<Uint8Array | string>;
  bulkInsert(count: number): Promise<number>;
  lockIncrementJson(id: number): Promise<Uint8Array | string | null>;
  close(): Promise<void>;
}

const CATS = ['tech', 'news', 'ops', 'rust'] as const;

function deterministicAttr(seq: number, source: 'seed' | 'bulk'): string {
  const category = CATS[seq % CATS.length];
  const priority = (seq % 5) + 1;
  return JSON.stringify({ category, priority, source });
}

export async function ensurePgSeeded(connectionString: string): Promise<void> {
  const pool = new pg.Pool({ connectionString, max: 2 });
  try {
    for (let i = 0; i < 30; i++) {
      try {
        await pool.query('SELECT 1');
        break;
      } catch (err) {
        if (i === 29) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "authors" (
        "id" SERIAL PRIMARY KEY,
        "username" VARCHAR(255) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS "chirps" (
        "id" SERIAL PRIMARY KEY,
        "text" VARCHAR(255) NOT NULL,
        "author_id" INTEGER NOT NULL REFERENCES "authors"("id") ON DELETE RESTRICT,
        "attributes" JSONB NOT NULL DEFAULT '{}'::jsonb,
        "counter" INTEGER NOT NULL DEFAULT 0,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS "chirps_author_id_idx" ON "chirps" ("author_id");
      CREATE INDEX IF NOT EXISTS "chirps_attributes_gin" ON "chirps" USING GIN ("attributes");
    `);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const aIds = Array.from({ length: 10 }, (_, i) => i + 1);
      const aNames = aIds.map((id) => `author${id}`);
      await client.query(
        `INSERT INTO "authors" ("id", "username")
         SELECT * FROM unnest($1::int[], $2::text[])
         ON CONFLICT ("id") DO NOTHING`,
        [aIds, aNames],
      );
      const cIds = Array.from({ length: 1000 }, (_, i) => i + 1);
      const cTexts = cIds.map((id) => `Chirp ${id}`);
      const cAuthorIds = cIds.map((id) => ((id - 1) % 10) + 1);
      const cAttrs = cIds.map((id) => deterministicAttr(id, 'seed'));
      await client.query(
        `INSERT INTO "chirps" ("id", "text", "author_id", "attributes", "counter")
         SELECT id, text, author_id, attr::jsonb, 0
         FROM unnest($1::int[], $2::text[], $3::int[], $4::text[]) AS v(id, text, author_id, attr)
         ON CONFLICT ("id") DO NOTHING`,
        [cIds, cTexts, cAuthorIds, cAttrs],
      );
      await client.query(`
        SELECT setval(pg_get_serial_sequence('authors', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "authors"), 1), 1), true);
        SELECT setval(pg_get_serial_sequence('chirps', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "chirps"), 1), 1), true);
      `);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

interface RawRow {
  id: number;
  text: string;
  author_id: number;
  attributes: unknown;
  counter: number;
  created_at: Date | string;
  author_ref_id: number;
  author_username: string;
}

function mapRow(r: RawRow): ChirpDto {
  const attrs = typeof r.attributes === 'string'
    ? (JSON.parse(r.attributes) as Record<string, unknown>)
    : ((r.attributes as Record<string, unknown>) ?? {});
  const ts = r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at);
  return {
    id: Number(r.id),
    text: r.text,
    author_id: Number(r.author_id),
    attributes: attrs,
    counter: Number(r.counter),
    created_at: ts,
    author: {
      id: Number(r.author_ref_id),
      username: r.author_username,
    },
  };
}

let bulkSeq = 0;

function makeBulkArrays(count: number) {
  const texts = new Array<string>(count);
  const authorIds = new Array<number>(count);
  const attrs = new Array<string>(count);
  for (let i = 0; i < count; i++) {
    const seq = ++bulkSeq;
    texts[i] = `Bulk chirp ${seq}`;
    authorIds[i] = (i % 10) + 1;
    attrs[i] = deterministicAttr(seq, 'bulk');
  }
  return { texts, authorIds, attrs };
}

export function createS9Repo(
  impl: string,
  connectionString: string,
  poolSize: number,
  native: ReturnType<typeof openNativeLib> | null,
): S9RepoAdapter {
  if (impl === 'pg-v8') {
    const pool = new pg.Pool({ connectionString, max: poolSize });
    return {
      async getPkJson(id: number) {
        const res = await pool.query<RawRow>(
          `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                  a.id AS author_ref_id, a.username AS author_username
           FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id WHERE c.id = $1`,
          [id],
        );
        return res.rows.length > 0 ? JSON.stringify(mapRow(res.rows[0])) : null;
      },
      async getPageJson(page: number, perPage = 50) {
        const offset = (page - 1) * perPage;
        const [cntRes, rowsRes] = await Promise.all([
          pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM "chirps"'),
          pool.query<RawRow>(
            `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                    a.id AS author_ref_id, a.username AS author_username
             FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
             ORDER BY c.id DESC LIMIT $1 OFFSET $2`,
            [perPage, offset],
          ),
        ]);
        return JSON.stringify({
          items: rowsRes.rows.map(mapRow),
          count: Number(cntRes.rows[0]?.count ?? 0),
          page,
        });
      },
      async findJsonbJson(category: string, minPriority: number, limit = 50) {
        const res = await pool.query<RawRow>(
          `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                  a.id AS author_ref_id, a.username AS author_username
           FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
           WHERE c.attributes @> jsonb_build_object('category', $1::text)
             AND COALESCE((c.attributes->>'priority')::int, 0) >= $2
           ORDER BY c.id DESC LIMIT $3`,
          [category, minPriority, limit],
        );
        const items = res.rows.map(mapRow);
        return JSON.stringify({ items, count: items.length });
      },
      async bulkInsert(count: number) {
        const { texts, authorIds, attrs } = makeBulkArrays(count);
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
             SELECT t, a, attr::jsonb, 0
             FROM unnest($1::text[], $2::int[], $3::text[]) AS v(t, a, attr)`,
            [texts, authorIds, attrs],
          );
          await client.query('COMMIT');
          return count;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      async lockIncrementJson(id: number) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const locked = await client.query<{ id: number; counter: number }>(
            'SELECT "id", "counter" FROM "chirps" WHERE "id" = $1 FOR UPDATE',
            [id],
          );
          if (locked.rows.length === 0) {
            await client.query('ROLLBACK');
            return null;
          }
          const next = Number(locked.rows[0].counter) + 1;
          await client.query('UPDATE "chirps" SET "counter" = $1 WHERE "id" = $2', [next, id]);
          await client.query('COMMIT');
          return JSON.stringify({ id, counter: next });
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
  }

  if (impl === 'postgres-4') {
    const sql = postgres(connectionString, {
      max: poolSize,
      prepare: true,
      idle_timeout: 30,
    });
    return {
      async getPkJson(id: number) {
        const rows = await sql<RawRow[]>`
          SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                 a.id AS author_ref_id, a.username AS author_username
          FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id WHERE c.id = ${id}
        `;
        return rows.length > 0 ? JSON.stringify(mapRow(rows[0])) : null;
      },
      async getPageJson(page: number, perPage = 50) {
        const offset = (page - 1) * perPage;
        const [cntRows, rows] = await Promise.all([
          sql<{ count: string }[]>`SELECT COUNT(*) AS count FROM "chirps"`,
          sql<RawRow[]>`
            SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                   a.id AS author_ref_id, a.username AS author_username
            FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
            ORDER BY c.id DESC LIMIT ${perPage} OFFSET ${offset}
          `,
        ]);
        return JSON.stringify({
          items: rows.map(mapRow),
          count: Number(cntRows[0]?.count ?? 0),
          page,
        });
      },
      async findJsonbJson(category: string, minPriority: number, limit = 50) {
        const rows = await sql<RawRow[]>`
          SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                 a.id AS author_ref_id, a.username AS author_username
          FROM "chirps" c INNER JOIN "authors" a ON a.id = c.author_id
          WHERE c.attributes @> jsonb_build_object('category', ${category}::text)
            AND COALESCE((c.attributes->>'priority')::int, 0) >= ${minPriority}
          ORDER BY c.id DESC LIMIT ${limit}
        `;
        const items = rows.map(mapRow);
        return JSON.stringify({ items, count: items.length });
      },
      async bulkInsert(count: number) {
        const { texts, authorIds, attrs } = makeBulkArrays(count);
        await sql.begin(async (tx) => {
          await tx`
            INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
            SELECT t, a, attr::jsonb, 0
            FROM unnest(${texts}::text[], ${authorIds}::int[], ${attrs}::text[]) AS v(t, a, attr)
          `;
        });
        return count;
      },
      async lockIncrementJson(id: number) {
        const res = await sql.begin(async (tx) => {
          const rows = await tx<{ id: number; counter: number }[]>`
            SELECT "id", "counter" FROM "chirps" WHERE "id" = ${id} FOR UPDATE
          `;
          if (rows.length === 0) return null;
          const next = Number(rows[0].counter) + 1;
          await tx`UPDATE "chirps" SET "counter" = ${next} WHERE "id" = ${id}`;
          return { id, counter: next };
        });
        return res ? JSON.stringify(res) : null;
      },
      async close() {
        await sql.end();
      },
    };
  }

  if (impl === 'rust-ffi-pg') {
    if (!native) throw new Error('Native library required for rust-ffi-pg');
    const rc = native.pgPoolInit(connectionString, poolSize);
    if (rc !== 0) throw new Error(`pgPoolInit failed with code ${rc}`);
    return {
      async getPkJson(id: number) {
        return await native.pgGetPkJsonBytes(id);
      },
      async getPageJson(page: number, perPage = 50) {
        return await native.pgGetPageJsonBytes(page, perPage);
      },
      async findJsonbJson(category: string, minPriority: number, limit = 50) {
        return await native.pgFindJsonbJsonBytes(category, minPriority, limit);
      },
      async bulkInsert(count: number) {
        return await native.pgBulkInsert(count);
      },
      async lockIncrementJson(id: number) {
        return await native.pgLockIncrementJsonBytes(id);
      },
      async close() {
        native.pgPoolClose();
      },
    };
  }

  throw new Error(`Unknown S9 IMPL: ${impl}`);
}
