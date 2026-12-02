/**
 * Raw SQL repository implementations (`pg.Pool` and `mysql2/promise`) for S9 ORM
 * vs Raw Driver baseline comparison.
 */

import { parseMysqlConnectionString } from '@netscript/database/adapters/mysql';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import pg from 'pg';
import {
  type ChirpDto,
  type DbEngine,
  deterministicAttributes,
  type JsonbResult,
  type LockResult,
  normalizeAttributes,
  normalizeIsoTimestamp,
  type PageResult,
  type S9Repository,
  SEED_AUTHOR_COUNT,
} from './types.ts';

interface RawJoinedRow {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly attributes: unknown;
  readonly counter: number;
  readonly created_at: Date | string;
  readonly author_ref_id: number;
  readonly author_username: string;
}

function mapRawRow(row: RawJoinedRow): ChirpDto {
  return {
    id: Number(row.id),
    text: row.text,
    author_id: Number(row.author_id),
    attributes: normalizeAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: normalizeIsoTimestamp(row.created_at),
    author: {
      id: Number(row.author_ref_id),
      username: row.author_username,
    },
  };
}

let bulkSeq = 0;

function nextBulkBatch(count: number): Array<{
  readonly text: string;
  readonly authorId: number;
  readonly attrJson: string;
}> {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const seq = ++bulkSeq;
    out[i] = {
      text: `Bulk chirp ${seq}`,
      authorId: (i % SEED_AUTHOR_COUNT) + 1,
      attrJson: JSON.stringify(deterministicAttributes(seq, 'bulk')),
    };
  }
  return out;
}

class PostgresRawRepository implements S9Repository {
  readonly #pool: pg.Pool;

  constructor(connectionString: string, poolSize: number) {
    this.#pool = new pg.Pool({ connectionString, max: poolSize });
  }

  async getPk(id: number): Promise<ChirpDto | null> {
    const res = await this.#pool.query<RawJoinedRow>(
      `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
              a.id AS author_ref_id, a.username AS author_username
       FROM "chirps" c
       INNER JOIN "authors" a ON a.id = c.author_id
       WHERE c.id = $1`,
      [id],
    );
    return res.rows.length > 0 ? mapRawRow(res.rows[0]) : null;
  }

  async getPage(page: number, perPage = 50): Promise<PageResult> {
    const offset = (page - 1) * perPage;
    const [countRes, rowsRes] = await Promise.all([
      this.#pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM "chirps"'),
      this.#pool.query<RawJoinedRow>(
        `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                a.id AS author_ref_id, a.username AS author_username
         FROM "chirps" c
         INNER JOIN "authors" a ON a.id = c.author_id
         ORDER BY c.id DESC
         LIMIT $1 OFFSET $2`,
        [perPage, offset],
      ),
    ]);
    return {
      items: rowsRes.rows.map(mapRawRow),
      count: Number(countRes.rows[0]?.count ?? 0),
      page,
    };
  }

  async bulkInsert(count: number): Promise<number> {
    const batch = nextBulkBatch(count);
    const texts = batch.map((b) => b.text);
    const authorIds = batch.map((b) => b.authorId);
    const attrs = batch.map((b) => b.attrJson);

    const client = await this.#pool.connect();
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
  }

  async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
    const res = await this.#pool.query<RawJoinedRow>(
      `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
              a.id AS author_ref_id, a.username AS author_username
       FROM "chirps" c
       INNER JOIN "authors" a ON a.id = c.author_id
       WHERE c.attributes @> jsonb_build_object('category', $1::text)
         AND COALESCE((c.attributes->>'priority')::int, 0) >= $2
       ORDER BY c.id DESC
       LIMIT $3`,
      [category, minPriority, limit],
    );
    const items = res.rows.map(mapRawRow);
    return { items, count: items.length };
  }

  async lockIncrement(id: number): Promise<LockResult | null> {
    const client = await this.#pool.connect();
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
      const nextCounter = Number(locked.rows[0].counter) + 1;
      await client.query(
        'UPDATE "chirps" SET "counter" = $1 WHERE "id" = $2',
        [nextCounter, id],
      );
      await client.query('COMMIT');
      return { id, counter: nextCounter };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

class MysqlRawRepository implements S9Repository {
  readonly #pool: mysql.Pool;

  constructor(connectionString: string, poolSize: number) {
    const cfg = parseMysqlConnectionString(connectionString);
    this.#pool = mysql.createPool({
      host: cfg.hostname,
      port: cfg.port ?? 3306,
      user: cfg.username,
      password: cfg.password,
      database: cfg.db,
      connectionLimit: poolSize,
      timezone: 'Z',
      waitForConnections: true,
    });
  }

  async getPk(id: number): Promise<ChirpDto | null> {
    const [rows] = await this.#pool.query<Array<RowDataPacket & RawJoinedRow>>(
      `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
              a.id AS author_ref_id, a.username AS author_username
       FROM chirps c
       INNER JOIN authors a ON a.id = c.author_id
       WHERE c.id = ?`,
      [id],
    );
    return rows.length > 0 ? mapRawRow(rows[0]) : null;
  }

  async getPage(page: number, perPage = 50): Promise<PageResult> {
    const offset = (page - 1) * perPage;
    const [[countRows], [rows]] = await Promise.all([
      this.#pool.query<Array<RowDataPacket & { count: number }>>(
        'SELECT COUNT(*) AS count FROM chirps',
      ),
      this.#pool.query<Array<RowDataPacket & RawJoinedRow>>(
        `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
                a.id AS author_ref_id, a.username AS author_username
         FROM chirps c
         INNER JOIN authors a ON a.id = c.author_id
         ORDER BY c.id DESC
         LIMIT ? OFFSET ?`,
        [perPage, offset],
      ),
    ]);
    return {
      items: rows.map(mapRawRow),
      count: Number(countRows[0]?.count ?? 0),
      page,
    };
  }

  async bulkInsert(count: number): Promise<number> {
    const batch = nextBulkBatch(count);
    const placeholders = Array.from({ length: batch.length }, () => '(?, ?, ?, 0)').join(',');
    const params: unknown[] = [];
    for (const row of batch) {
      params.push(row.text, row.authorId, row.attrJson);
    }
    const conn = await this.#pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO chirps (text, author_id, attributes, counter) VALUES ${placeholders}`,
        params,
      );
      await conn.commit();
      return count;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
    const [rows] = await this.#pool.query<Array<RowDataPacket & RawJoinedRow>>(
      `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
              a.id AS author_ref_id, a.username AS author_username
       FROM chirps c
       INNER JOIN authors a ON a.id = c.author_id
       WHERE JSON_UNQUOTE(JSON_EXTRACT(c.attributes, '$.category')) = ?
         AND CAST(JSON_EXTRACT(c.attributes, '$.priority') AS SIGNED) >= ?
       ORDER BY c.id DESC
       LIMIT ?`,
      [category, minPriority, limit],
    );
    const items = rows.map(mapRawRow);
    return { items, count: items.length };
  }

  async lockIncrement(id: number): Promise<LockResult | null> {
    const conn = await this.#pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<Array<RowDataPacket & { id: number; counter: number }>>(
        'SELECT id, counter FROM chirps WHERE id = ? FOR UPDATE',
        [id],
      );
      if (rows.length === 0) {
        await conn.rollback();
        return null;
      }
      const nextCounter = Number(rows[0].counter) + 1;
      await conn.execute(
        'UPDATE chirps SET counter = ? WHERE id = ?',
        [nextCounter, id],
      );
      await conn.commit();
      return { id, counter: nextCounter };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

export function createRawRepository(
  engine: DbEngine,
  connectionString: string,
  poolSize: number,
): S9Repository {
  return engine === 'mysql'
    ? new MysqlRawRepository(connectionString, poolSize)
    : new PostgresRawRepository(connectionString, poolSize);
}
