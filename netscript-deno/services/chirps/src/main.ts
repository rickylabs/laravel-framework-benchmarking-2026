/**
 * Chirper Service entrypoint (auto-selects MySQL 8.4 or PostgreSQL 18 via DB_PROVIDER).
 *
 * @module
 */

import { getChirperDatabase, resolveDbProvider } from '@netscript-deno/database';
import { migrateAndSeed } from '../../../database/scripts/migrate-and-seed.ts';
import { startChirperServer } from './server.ts';

if (import.meta.main) {
  if (Deno.args[0] === 'migrate') {
    await migrateAndSeed(Deno.args[1]);
    Deno.exit(0);
  }

  const db = await getChirperDatabase(resolveDbProvider());
  await startChirperServer(db);
}
