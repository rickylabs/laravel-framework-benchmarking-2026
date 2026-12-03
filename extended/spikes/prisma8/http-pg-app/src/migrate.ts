import { createLogger } from '@netscript/logger';
import pg from 'pg';

const logger = createLogger('spike-http-pg-migrate');

const SEED_TIMESTAMP = '2026-01-01T00:00:00.000Z';
const SEED_AUTHOR_COUNT = 10;
const SEED_CHIRP_COUNT = 200;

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
        "username" VARCHAR(255) NOT NULL,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
        "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS "chirps" (
        "id" SERIAL PRIMARY KEY,
        "text" VARCHAR(255) NOT NULL,
        "author_id" INTEGER NOT NULL REFERENCES "authors"("id") ON DELETE RESTRICT,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
        "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS "chirps_author_id_idx" ON "chirps" ("author_id");
    `);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authorIds = Array.from({ length: SEED_AUTHOR_COUNT }, (_, i) => i + 1);
      const authorNames = authorIds.map((id) => `author${id}`);
      await client.query(
        `INSERT INTO "authors" ("id", "username", "created_at", "updated_at")
         SELECT id, username, $3::timestamptz, $3::timestamptz
         FROM unnest($1::int[], $2::text[]) AS v(id, username)
         ON CONFLICT ("id") DO NOTHING`,
        [authorIds, authorNames, SEED_TIMESTAMP],
      );

      const chirpIds = Array.from({ length: SEED_CHIRP_COUNT }, (_, i) => i + 1);
      const chirpTexts = chirpIds.map((id) => `Chirp ${id}`);
      const chirpAuthorIds = chirpIds.map((id) => ((id - 1) % SEED_AUTHOR_COUNT) + 1);
      await client.query(
        `INSERT INTO "chirps" ("id", "text", "author_id", "created_at", "updated_at")
         SELECT id, text, author_id, $4::timestamptz, $4::timestamptz
         FROM unnest($1::int[], $2::text[], $3::int[]) AS v(id, text, author_id)
         ON CONFLICT ("id") DO NOTHING`,
        [chirpIds, chirpTexts, chirpAuthorIds, SEED_TIMESTAMP],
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
    logger.info('Seeded Chirper Postgres database (10 authors, 200 chirps)');
  } finally {
    await pool.end();
  }
}
