/**
 * Tree-shaken PostgreSQL 18 standalone CLI entrypoint (`chirper migrate` | `chirper serve`).
 *
 * Statically imports ONLY `database/postgres/mod.ts` so `deno bundle` omits all
 * MySQL / unused database drivers and WASM engines.
 *
 * @module
 */

import { db } from '../../../database/postgres/mod.ts';
import { toDatabaseHandle } from '../../../database/shared/types.ts';
import { runChirperCli } from './cli.ts';

if (import.meta.main) {
  await runChirperCli(() => Promise.resolve(toDatabaseHandle(db)), 'postgres');
}
