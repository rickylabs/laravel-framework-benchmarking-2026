/**
 * Engine-isolated MikroORM v7 entrypoint for MySQL 8.4.
 */

import { MySqlDriver } from '@mikro-orm/mysql';
import { runSpikeCli } from './server.ts';

if (import.meta.main) {
  await runSpikeCli('mysql', MySqlDriver as never);
}
