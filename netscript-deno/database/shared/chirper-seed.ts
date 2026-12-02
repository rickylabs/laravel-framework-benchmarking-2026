/**
 * Shared idempotent seed fixtures for Chirper (10 authors, 200 chirps).
 *
 * Matches the upstream benchmark fixtures in laravel-rust, rocket, django-drf,
 * rails, beego-go, and laravel-php with timestamp 2026-01-01 00:00:00 UTC.
 *
 * @module
 */

import type { ChirperDbProvider, ChirperSeedClient } from './types.ts';

/** Canonical fixture timestamp matching upstream migrations. */
export const CHIRPER_SEED_TIMESTAMP = new Date('2026-01-01T00:00:00.000Z');
/** Total seeded authors expected by the benchmark. */
export const CHIRPER_AUTHOR_COUNT = 10;
/** Total seeded chirps expected by the benchmark. */
export const CHIRPER_CHIRP_COUNT = 200;

/** Generate the 10 deterministic benchmark authors (author1..author10). */
export function buildAuthorFixtures() {
  return Array.from({ length: CHIRPER_AUTHOR_COUNT }, (_, idx) => {
    const id = idx + 1;
    return {
      id,
      username: `author${id}`,
      created_at: CHIRPER_SEED_TIMESTAMP,
      updated_at: CHIRPER_SEED_TIMESTAMP,
    };
  });
}

/** Generate the 200 deterministic benchmark chirps (Chirp 1..Chirp 200). */
export function buildChirpFixtures() {
  return Array.from({ length: CHIRPER_CHIRP_COUNT }, (_, idx) => {
    const id = idx + 1;
    return {
      id,
      text: `Chirp ${id}`,
      author_id: ((id - 1) % CHIRPER_AUTHOR_COUNT) + 1,
      created_at: CHIRPER_SEED_TIMESTAMP,
      updated_at: CHIRPER_SEED_TIMESTAMP,
    };
  });
}

/** Idempotently insert all benchmark authors and chirps and align sequences. */
export async function seedChirperFixtures(
  client: ChirperSeedClient,
  provider: ChirperDbProvider,
): Promise<{ readonly authors: number; readonly chirps: number }> {
  await client.author.createMany({
    data: buildAuthorFixtures(),
    skipDuplicates: true,
  });

  await client.chirp.createMany({
    data: buildChirpFixtures(),
    skipDuplicates: true,
  });

  if (provider === 'mysql') {
    await client.$executeRawUnsafe('ALTER TABLE `authors` AUTO_INCREMENT = 11');
    await client.$executeRawUnsafe('ALTER TABLE `chirps` AUTO_INCREMENT = 201');
  } else {
    await client.$executeRawUnsafe(
      "SELECT setval(pg_get_serial_sequence('authors', 'id'), COALESCE((SELECT MAX(id) FROM authors), 1), true)",
    );
    await client.$executeRawUnsafe(
      "SELECT setval(pg_get_serial_sequence('chirps', 'id'), COALESCE((SELECT MAX(id) FROM chirps), 1), true)",
    );
  }

  const [authors, chirps] = await Promise.all([
    client.author.count(),
    client.chirp.count(),
  ]);
  return { authors, chirps };
}
