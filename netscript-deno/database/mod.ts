/**
 * Database facade supporting both MySQL 8.4 and PostgreSQL 18 via DB_PROVIDER.
 *
 * @module
 */

import {
  type ChirperDatabaseHandle,
  type ChirperDbProvider,
  toDatabaseHandle,
} from './shared/types.ts';

export { runStandaloneMigrateAndSeed } from './shared/chirper-ddl.ts';
export { toDatabaseHandle } from './shared/types.ts';
export type {
  AuthorRow,
  ChirperDatabaseHandle,
  ChirperDbClient,
  ChirperDbProvider,
  ChirperRelationLoadStrategy,
  ChirperSeedClient,
  ChirpWithAuthorRow,
} from './shared/types.ts';

/** Resolve the active Chirper database provider from environment or URI scheme. */
export function resolveDbProvider(explicit?: string): ChirperDbProvider {
  const raw = (explicit ?? Deno.env.get('DB_PROVIDER') ?? Deno.env.get('DB_CONNECTION') ?? '')
    .trim()
    .toLowerCase();
  if (raw === 'postgres' || raw === 'postgresql' || raw === 'pgsql' || raw === 'pg') {
    return 'postgres';
  }
  if (raw === 'mysql') {
    return 'mysql';
  }

  const databaseUrl = (Deno.env.get('DATABASE_URL') ?? '').trim().toLowerCase();
  if (databaseUrl.startsWith('postgres://') || databaseUrl.startsWith('postgresql://')) {
    return 'postgres';
  }
  if (Deno.env.get('POSTGRES_URI') && !Deno.env.get('MYSQL_URI')) {
    return 'postgres';
  }

  return 'mysql';
}

/** Dynamically load only the selected database provider's Prisma client and adapter. */
export async function getChirperDatabase(
  provider: ChirperDbProvider = resolveDbProvider(),
): Promise<ChirperDatabaseHandle> {
  if (provider === 'postgres') {
    const { db } = await import('./postgres/mod.ts');
    return toDatabaseHandle(db);
  }
  const { db } = await import('./mysql/mod.ts');
  return toDatabaseHandle(db);
}
