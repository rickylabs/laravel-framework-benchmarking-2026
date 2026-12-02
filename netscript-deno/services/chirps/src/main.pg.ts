/**
 * Dedicated PostgreSQL 18 Chirper Service entrypoint (used by Dockerfile.pg).
 *
 * @module
 */

import { toDatabaseHandle } from '@netscript-deno/database';
import { db } from '../../../database/postgres/mod.ts';
import { migrateAndSeedPostgres } from '../../../database/postgres/scripts/migrate-and-seed.ts';
import { startChirperServer } from './server.ts';

if (import.meta.main) {
  if (Deno.args[0] === 'migrate') {
    await migrateAndSeedPostgres();
    Deno.exit(0);
  }

  await startChirperServer(toDatabaseHandle(db));
}
