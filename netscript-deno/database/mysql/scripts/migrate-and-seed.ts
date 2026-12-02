/**
 * MySQL-only migrate deploy + seed entrypoint (no PostgreSQL module dependencies).
 *
 * @module
 */

import { runMigrateAndSeed } from '../../shared/migrate-runner.ts';
import { toDatabaseHandle } from '../../shared/types.ts';
import { db } from '../mod.ts';

/** Apply pending MySQL Prisma migrations and idempotently seed Chirper data. */
export async function migrateAndSeedMysql(): Promise<void> {
  const dbRoot = new URL('..', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
  await runMigrateAndSeed('mysql', dbRoot, () => Promise.resolve(toDatabaseHandle(db)));
}

if (import.meta.main) {
  await migrateAndSeedMysql();
}
