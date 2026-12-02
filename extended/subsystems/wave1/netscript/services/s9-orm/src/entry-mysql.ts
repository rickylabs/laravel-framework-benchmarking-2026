/**
 * Engine-isolated S9 entrypoint for MySQL 8.4 (`database/mysql/mod.ts`).
 */

import { getMysql } from '../../../database/mysql/mod.ts';
import { runS9Cli } from './server.ts';
import type { S9PrismaClient } from './types.ts';

await runS9Cli('mysql', async () => {
  return (await getMysql()) as unknown as S9PrismaClient;
});
