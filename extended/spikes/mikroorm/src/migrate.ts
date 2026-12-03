/**
 * Idempotent MikroORM v7 SchemaGenerator DDL + deterministic seed runner
 * for both Track S9 (10 authors / 1,000 chirps) and Phase C Chirper (10 authors / 200 chirps).
 */

import { createLogger } from '@netscript/logger';
import { AuthorChirper, ChirpChirper } from './entities.chirper.ts';
import { AuthorS9, type AuthorS9Entity, getS9Entities } from './entities.s9.ts';
import type { SqlMikroOrmInstance } from './orm-factory.ts';
import {
  CHIRPER_SEED_CHIRP_COUNT,
  CHIRPER_SEED_TIMESTAMP,
  type DbEngine,
  deterministicAttributes,
  S9_SEED_CHIRP_COUNT,
  SEED_AUTHOR_COUNT,
  type SpikeMode,
} from './types.ts';

const logger = createLogger('spike-mikroorm-migrate');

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

async function alignSequences(
  orm: SqlMikroOrmInstance,
  engine: DbEngine,
  nextAuthorId: number,
  nextChirpId: number,
): Promise<void> {
  const em = orm.em.fork();
  if (engine === 'mysql') {
    await em.execute(`ALTER TABLE authors AUTO_INCREMENT = ${nextAuthorId}`);
    await em.execute(`ALTER TABLE chirps AUTO_INCREMENT = ${nextChirpId}`);
  } else {
    await em.execute(
      `SELECT setval(pg_get_serial_sequence('authors', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "authors"), 1), 1), true)`,
    );
    await em.execute(
      `SELECT setval(pg_get_serial_sequence('chirps', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "chirps"), 1), 1), true)`,
    );
  }
}

export async function runMigrateAndSeed(
  engine: DbEngine,
  spikeMode: SpikeMode,
  orm: SqlMikroOrmInstance,
): Promise<{ readonly authors: number; readonly chirps: number; readonly schemaUpdateSqlLen: number }> {
  const started = performance.now();
  await withRetry(`${engine}-connect`, async () => {
    await orm.em.fork().execute('SELECT 1');
  });

  const updateSql = await orm.schema.getUpdateSchemaSQL({ wrap: false });
  if (updateSql.trim().length > 0) {
    await orm.schema.update({ wrap: false });
  }

  const em = orm.em.fork();
  if (spikeMode === 'chirper') {
    const existingAuthors = await em.count(AuthorChirper);
    if (existingAuthors < SEED_AUTHOR_COUNT) {
      const authors = Array.from({ length: SEED_AUTHOR_COUNT }, (_v, idx) => {
        const id = idx + 1;
        return {
          id,
          username: `author${id}`,
          createdAt: CHIRPER_SEED_TIMESTAMP,
          updatedAt: CHIRPER_SEED_TIMESTAMP,
        };
      });
      await em.qb(AuthorChirper).insert(authors).onConflict('id').ignore().execute('run');
    }

    const existingChirps = await em.count(ChirpChirper);
    if (existingChirps < CHIRPER_SEED_CHIRP_COUNT) {
      const chirps = Array.from({ length: CHIRPER_SEED_CHIRP_COUNT }, (_v, idx) => {
        const id = idx + 1;
        return {
          id,
          text: `Chirp ${id}`,
          author: ((id - 1) % SEED_AUTHOR_COUNT) + 1,
          createdAt: CHIRPER_SEED_TIMESTAMP,
          updatedAt: CHIRPER_SEED_TIMESTAMP,
        };
      });
      await em.qb(ChirpChirper).insert(chirps).onConflict('id').ignore().execute('run');
    }

    await alignSequences(orm, engine, SEED_AUTHOR_COUNT + 1, CHIRPER_SEED_CHIRP_COUNT + 1);
    const [authorsCount, chirpsCount] = await Promise.all([
      em.count(AuthorChirper),
      em.count(ChirpChirper),
    ]);
    logger.info('MikroORM Phase C schema migrate + seed completed', {
      engine,
      authors: authorsCount,
      chirps: chirpsCount,
      schemaUpdateSqlLen: updateSql.length,
      durationMs: Number((performance.now() - started).toFixed(1)),
    });
    return { authors: authorsCount, chirps: chirpsCount, schemaUpdateSqlLen: updateSql.length };
  }

  // Track S9 schema + deterministic 10 authors / 1,000 chirps
  const [, ChirpS9Entity] = getS9Entities(engine);
  const existingAuthors = await em.count(AuthorS9);
  if (existingAuthors < SEED_AUTHOR_COUNT) {
    const authors = Array.from({ length: SEED_AUTHOR_COUNT }, (_v, idx) => {
      const id = idx + 1;
      return { id, username: `author${id}` };
    });
    await em.qb(AuthorS9).insert(authors).onConflict('id').ignore().execute('run');
  }

  const existingChirps = await em.count(ChirpS9Entity);
  if (existingChirps < S9_SEED_CHIRP_COUNT) {
    const chunkSize = 500;
    for (let start = 1; start <= S9_SEED_CHIRP_COUNT; start += chunkSize) {
      const end = Math.min(S9_SEED_CHIRP_COUNT, start + chunkSize - 1);
      const batch = [];
      for (let i = start; i <= end; i++) {
        batch.push({
          id: i,
          text: `Chirp ${i}`,
          author: (((i - 1) % SEED_AUTHOR_COUNT) + 1) as unknown as AuthorS9Entity,
          attributes: deterministicAttributes(i, 'seed'),
          counter: 0,
        });
      }
      await em.qb(ChirpS9Entity).insert(batch).onConflict('id').ignore().execute('run');
    }
  }

  await alignSequences(orm, engine, SEED_AUTHOR_COUNT + 1, S9_SEED_CHIRP_COUNT + 1);
  const [authorsCount, chirpsCount] = await Promise.all([
    em.count(AuthorS9),
    em.count(ChirpS9Entity),
  ]);
  logger.info('MikroORM S9 schema migrate + seed completed', {
    engine,
    authors: authorsCount,
    chirps: chirpsCount,
    schemaUpdateSqlLen: updateSql.length,
    durationMs: Number((performance.now() - started).toFixed(1)),
  });
  return { authors: authorsCount, chirps: chirpsCount, schemaUpdateSqlLen: updateSql.length };
}
