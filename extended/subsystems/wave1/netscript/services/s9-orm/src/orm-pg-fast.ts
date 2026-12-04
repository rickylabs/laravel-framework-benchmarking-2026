/**
 * Opt-in `pg-fast` (`@netscript/database/pg-fast`, `postgres@4.2.0`) repository
 * implementation for Wave F1 Track S9 (`ORM_MODE=pg-fast`).
 */

import { createPgFastClient, type PgFastParameter, type PgFastSqlClient } from '@netscript/database/pg-fast';
import {
  type ChirpDto,
  deterministicAttributes,
  type JsonbResult,
  type LockResult,
  normalizeAttributes,
  normalizeIsoTimestamp,
  type PageResult,
  type S9Repository,
  SEED_AUTHOR_COUNT,
} from './types.ts';

interface PgFastJoinedRow extends Record<string, unknown> {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly attributes: unknown;
  readonly counter: number;
  readonly created_at: Date | string;
  readonly author_ref_id: number;
  readonly author_username: string;
}

function mapPgFastRow(row: PgFastJoinedRow): ChirpDto {
  return {
    id: Number(row.id),
    text: String(row.text),
    author_id: Number(row.author_id),
    attributes: normalizeAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: normalizeIsoTimestamp(row.created_at),
    author: {
      id: Number(row.author_ref_id),
      username: String(row.author_username),
    },
  };
}

let bulkSeq = 0;

function nextBulkBatchJson(count: number): string {
  const out = new Array<{
    readonly text: string;
    readonly authorId: number;
    readonly attributes: ReturnType<typeof deterministicAttributes>;
  }>(count);
  for (let i = 0; i < count; i++) {
    const seq = ++bulkSeq;
    out[i] = {
      text: `Bulk chirp ${seq}`,
      authorId: (i % SEED_AUTHOR_COUNT) + 1,
      attributes: deterministicAttributes(seq, 'bulk'),
    };
  }
  return JSON.stringify(out);
}

class PostgresPgFastRepository implements S9Repository {
  readonly #sql: PgFastSqlClient;

  constructor(connectionString: string, poolSize: number) {
    this.#sql = createPgFastClient({ connectionString, max: poolSize });
  }

  async getPk(id: number): Promise<ChirpDto | null> {
    const rows = await this.#sql.unsafe<PgFastJoinedRow>(
      `SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at,
              a.id AS author_ref_id, a.username AS author_username
       FROM "chirps" c
       INNER JOIN "authors" a ON a.id = c.author_id
       WHERE c.id = $1`,
      [id],
    );
    return rows.length > 0 ? mapPgFastRow(rows[0]) : null;
  }

  async getPage(page: number, perPage = 50): Promise<PageResult> {
    const offset = (page - 1) * perPage;
    const [countRows, rows] = await Promise.all([
      this.#sql.unsafe<{ readonly count: string | number }>(
        'SELECT COUNT(*) AS count FROM "chirps"',
      ),
      this.#sql.unsafe<PgFastJoinedRow>(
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
      items: rows.map(mapPgFastRow),
      count: Number(countRows[0]?.count ?? 0),
      page,
    };
  }

  async bulkInsert(count: number): Promise<number> {
    const batchJson: PgFastParameter = nextBulkBatchJson(count);
    await this.#sql.begin(async (tx) => {
      await tx.unsafe(
        `INSERT INTO "chirps" ("text", "author_id", "attributes", "counter")
         SELECT v.text, v."authorId", v.attributes, 0
         FROM jsonb_to_recordset(($1::text)::jsonb) AS v(text text, "authorId" int, attributes jsonb)`,
        [batchJson],
      );
    });
    return count;
  }

  async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
    const rows = await this.#sql.unsafe<PgFastJoinedRow>(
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
    const items = rows.map(mapPgFastRow);
    return { items, count: items.length };
  }

  async lockIncrement(id: number): Promise<LockResult | null> {
    return await this.#sql.begin(async (tx) => {
      const locked = await tx.unsafe<{ readonly id: number; readonly counter: number }>(
        'SELECT "id", "counter" FROM "chirps" WHERE "id" = $1 FOR UPDATE',
        [id],
      );
      if (locked.length === 0) {
        return null;
      }
      const nextCounter = Number(locked[0].counter) + 1;
      await tx.unsafe(
        'UPDATE "chirps" SET "counter" = $1 WHERE "id" = $2',
        [nextCounter, id],
      );
      return { id, counter: nextCounter };
    });
  }

  async close(): Promise<void> {
    await this.#sql.end();
  }
}

export function createPgFastRepository(
  connectionString: string,
  poolSize: number,
): S9Repository {
  return new PostgresPgFastRepository(connectionString, poolSize);
}
