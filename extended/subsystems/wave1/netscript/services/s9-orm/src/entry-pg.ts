/**
 * Engine-isolated S9 entrypoint for PostgreSQL 18 (`database/postgres/mod.ts`).
 */

import { getPostgres } from '../../../database/postgres/mod.ts';
import { runS9Cli } from './server.ts';
import type { S9PrismaClient } from './types.ts';

await runS9Cli('postgres', async () => {
  return (await getPostgres()) as unknown as S9PrismaClient;
});
