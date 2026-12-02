/**
 * Idempotent Chirper seed script for PostgreSQL 18.
 *
 * @module
 */

import { seedChirperFixtures } from '../../shared/chirper-seed.ts';
import { db } from '../mod.ts';

/** Seed the PostgreSQL Chirper database with 10 authors and 200 chirps. */
export async function seedPostgres(): Promise<{ readonly authors: number; readonly chirps: number }> {
  const client = await db.getClient();
  return await seedChirperFixtures(client, 'postgres');
}

if (import.meta.main) {
  try {
    const counts = await seedPostgres();
    console.log(
      `Seeded PostgreSQL Chirper fixtures: ${counts.authors} authors, ${counts.chirps} chirps.`,
    );
  } finally {
    await db.disconnect();
  }
}
