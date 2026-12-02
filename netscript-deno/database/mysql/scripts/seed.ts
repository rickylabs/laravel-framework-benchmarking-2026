/**
 * Idempotent Chirper seed script for MySQL 8.4.
 *
 * @module
 */

import { seedChirperFixtures } from '../../shared/chirper-seed.ts';
import { db } from '../mod.ts';

/** Seed the MySQL Chirper database with 10 authors and 200 chirps. */
export async function seedMysql(): Promise<{ readonly authors: number; readonly chirps: number }> {
  const client = await db.getClient();
  return await seedChirperFixtures(client, 'mysql');
}

if (import.meta.main) {
  try {
    const counts = await seedMysql();
    console.log(`Seeded MySQL Chirper fixtures: ${counts.authors} authors, ${counts.chirps} chirps.`);
  } finally {
    await db.disconnect();
  }
}
