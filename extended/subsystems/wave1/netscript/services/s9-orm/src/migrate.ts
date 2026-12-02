/**
 * Idempotent DDL creation & deterministic seeding for Wave F1 S9 ORM
 * across PostgreSQL 18 (JSONB + GIN) and MySQL 8.4 (JSON).
 */

import { parseMysqlConnectionString } from '@netscript/database/adapters/mysql';
import { createLogger } from '@netscript/logger';
import mysql from 'mysql2/promise';
import pg from 'pg';
import {
  type DbEngine,
  deterministicAttributes,
  SEED_AUTHOR_COUNT,
  SEED_CHIRP_COUNT,
} from './types.ts';

const logger = createLogger('wave1-s9-migrate');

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

async function migratePostgres(connectionString: string): Promise<void> {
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
  } finally {
    await pool.end();
  }
}

async function migrateMysql(connectionString: string): Promise<void> {
  const cfg = parseMysqlConnectionString(connectionString);
  const pool = mysql.createPool({
    host: cfg.hostname,
    port: cfg.port ?? 3306,
    user: cfg.username,
    password: cfg.password,
    database: cfg.db,
    connectionLimit: 2,
    timezone: 'Z',
    waitForConnections: true,
  });
  try {
    await withRetry('mysql-connect', async () => {
      await pool.query('SELECT 1');
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS authors (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(255) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chirps (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        text VARCHAR(255) NOT NULL,
        author_id INT NOT NULL,
        attributes JSON NOT NULL,
        counter INT NOT NULL DEFAULT 0,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        CONSTRAINT chirps_author_id_fkey FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE RESTRICT,
        INDEX chirps_author_id_idx (author_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const authorPlaceholders = Array.from({ length: SEED_AUTHOR_COUNT }, () => '(?, ?)').join(
        ',',
      );
      const authorParams: unknown[] = [];
      for (let i = 1; i <= SEED_AUTHOR_COUNT; i++) {
        authorParams.push(i, `author${i}`);
      }
      await conn.query(
        `INSERT IGNORE INTO authors (id, username) VALUES ${authorPlaceholders}`,
        authorParams,
      );

      const chunkSize = 500;
      for (let start = 1; start <= SEED_CHIRP_COUNT; start += chunkSize) {
        const end = Math.min(SEED_CHIRP_COUNT, start + chunkSize - 1);
        const count = end - start + 1;
        const placeholders = Array.from({ length: count }, () => '(?, ?, ?, ?, 0)').join(',');
        const params: unknown[] = [];
        for (let i = start; i <= end; i++) {
          params.push(
            i,
            `Chirp ${i}`,
            ((i - 1) % SEED_AUTHOR_COUNT) + 1,
            JSON.stringify(deterministicAttributes(i, 'seed')),
          );
        }
        await conn.query(
          `INSERT IGNORE INTO chirps (id, text, author_id, attributes, counter) VALUES ${placeholders}`,
          params,
        );
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  } finally {
    await pool.end();
  }
}

export async function runMigrateAndSeed(
  engine: DbEngine,
  connectionString: string,
): Promise<void> {
  const started = performance.now();
  if (engine === 'mysql') {
    await migrateMysql(connectionString);
  } else {
    await migratePostgres(connectionString);
  }
  logger.info('S9 schema migrate + deterministic seed completed', {
    engine,
    authors: SEED_AUTHOR_COUNT,
    chirps: SEED_CHIRP_COUNT,
    durationMs: Number((performance.now() - started).toFixed(1)),
  });
}
