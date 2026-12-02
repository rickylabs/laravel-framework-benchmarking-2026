/**
 * S9Orm Service — Dynamic workspace entrypoint dispatching `DB_ENGINE=postgres|mysql`.
 * Compiled container builds use engine-isolated `entry-pg.ts` and `entry-mysql.ts`.
 */

import { runS9Cli } from './server.ts';
import { parseDbEngine, type S9PrismaClient } from './types.ts';

const engine = parseDbEngine(Deno.env.get('DB_ENGINE'));

await runS9Cli(engine, async () => {
  if (engine === 'mysql') {
    const mod = await import('../../../database/mysql/mod.ts');
    return (await mod.getMysql()) as unknown as S9PrismaClient;
  }
  const mod = await import('../../../database/postgres/mod.ts');
  return (await mod.getPostgres()) as unknown as S9PrismaClient;
});
