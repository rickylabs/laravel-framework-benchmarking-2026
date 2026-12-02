/**
 * Unified idempotent database migration + seed runner for MySQL 8.4 and PostgreSQL 18.
 *
 * @module
 */

import { getChirperDatabase, resolveDbProvider } from '../mod.ts';
import { runMigrateAndSeed } from '../shared/migrate-runner.ts';

/** Run Prisma `migrate deploy` and idempotent Chirper fixture seeding for the active provider. */
export async function migrateAndSeed(explicitProvider?: string): Promise<void> {
  const provider = resolveDbProvider(explicitProvider);
  const dbRoot = new URL(`../${provider}`, import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
  await runMigrateAndSeed(provider, dbRoot, () => getChirperDatabase(provider));
}

if (import.meta.main) {
  await migrateAndSeed(Deno.args[0]);
}
