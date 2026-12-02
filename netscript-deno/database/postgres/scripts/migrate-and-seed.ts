/**
 * PostgreSQL-only migrate deploy + seed entrypoint (no MySQL module dependencies).
 *
 * @module
 */

import { runMigrateAndSeed } from '../../shared/migrate-runner.ts';
import { toDatabaseHandle } from '../../shared/types.ts';
import { db } from '../mod.ts';

/** Apply pending PostgreSQL Prisma migrations and idempotently seed Chirper data. */
export async function migrateAndSeedPostgres(): Promise<void> {
  const dbRoot = new URL('..', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
  await runMigrateAndSeed('postgres', dbRoot, () => Promise.resolve(toDatabaseHandle(db)));
}

if (import.meta.main) {
  await migrateAndSeedPostgres();
}
