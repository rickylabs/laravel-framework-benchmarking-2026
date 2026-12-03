/**
 * Engine-isolated MikroORM v7 entrypoint for PostgreSQL 18.
 */

import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { runSpikeCli } from './server.ts';

if (import.meta.main) {
  await runSpikeCli('postgres', PostgreSqlDriver as never);
}
