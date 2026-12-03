import { createLogger } from '@netscript/logger';
import pg from 'pg';
import {
  deterministicAttributes,
  SEED_AUTHOR_COUNT,
  SEED_CHIRP_COUNT,
} from './types.ts';

const logger = createLogger('spike-s9-migrate');

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const maxAttempts = 30;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`${label} failed after ${maxAttempts} attempts: ${String(lastError)}`);
}

export async function runMigrateAndSeed(connectionString: string): Promise<void> {
  const pool = new pg.Pool({ connectionString, max: 2 });
  try {
    await withRetry('postgres-connect', async () => {
      await pool.query('SELECT 1');
    });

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
      const authorIds: number[] = [];
      const authorNames: string[] = [];
      for (let i = 1; i <= SEED_AUTHOR_COUNT; i++) {
        authorIds.push(i);
        authorNames.push(`author${i}`);
      }
      await client.query(
        `INSERT INTO "authors" ("id", "username")
         SELECT * FROM unnest($1::int[], $2::text[])
         ON CONFLICT ("id") DO NOTHING`,
        [authorIds, authorNames],
      );

      const chirpIds: number[] = [];
      const chirpTexts: string[] = [];
      const chirpAuthorIds: number[] = [];
      const chirpAttrs: string[] = [];
      for (let i = 1; i <= SEED_CHIRP_COUNT; i++) {
        chirpIds.push(i);
        chirpTexts.push(`Chirp ${i}`);
        chirpAuthorIds.push(((i - 1) % SEED_AUTHOR_COUNT) + 1);
        chirpAttrs.push(JSON.stringify(deterministicAttributes(i, 'seed')));
      }
      await client.query(
        `INSERT INTO "chirps" ("id", "text", "author_id", "attributes", "counter")
         SELECT id, text, author_id, attr::jsonb, 0
         FROM unnest($1::int[], $2::text[], $3::int[], $4::text[]) AS v(id, text, author_id, attr)
         ON CONFLICT ("id") DO NOTHING`,
        [chirpIds, chirpTexts, chirpAuthorIds, chirpAttrs],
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
    logger.info('Seeded S9 Postgres database (10 authors, 1000 chirps)');
  } finally {
    await pool.end();
  }
}
