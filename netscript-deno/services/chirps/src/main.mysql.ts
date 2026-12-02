/**
 * Dedicated MySQL 8.4 Chirper Service entrypoint (used by Dockerfile).
 *
 * @module
 */

import { toDatabaseHandle } from '@netscript-deno/database';
import { db } from '../../../database/mysql/mod.ts';
import { migrateAndSeedMysql } from '../../../database/mysql/scripts/migrate-and-seed.ts';
import { startChirperServer } from './server.ts';

if (import.meta.main) {
  if (Deno.args[0] === 'migrate') {
    await migrateAndSeedMysql();
    Deno.exit(0);
  }

  await startChirperServer(toDatabaseHandle(db));
}
