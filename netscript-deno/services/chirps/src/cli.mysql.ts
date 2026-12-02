/**
 * Tree-shaken MySQL 8.4 standalone CLI entrypoint (`chirper migrate` | `chirper serve`).
 *
 * Statically imports ONLY `database/mysql/mod.ts` so `deno bundle` omits all
 * PostgreSQL / unused database drivers and WASM engines.
 *
 * Workaround note (NetScript v0.0.10 `@netscript/prisma-adapter-mysql` `#40`/`#42`):
 * `@netscript/prisma-adapter-mysql@0.0.10` omits `allowPublicKeyRetrieval` in
 * `toMysql2PoolOptions` (failing cold TCP `caching_sha2_password` handshakes on
 * `mysql2 >= 3.24.6`). During `migrate` ONLY, we execute a one-shot `SELECT 1`
 * over `mysql2/promise` with `?allowPublicKeyRetrieval=true` (matching what Prisma's
 * Rust CLI did in `netscript-deno`), then close it immediately so `chirper serve`
 * and all runtime queries run 100% on unmodified `@netscript/prisma-adapter-mysql`.
 *
 * @module
 */

import { getMysqlConfigFromEnv } from '@netscript/database/adapters/mysql';
import { createConnection } from 'mysql2/promise';
import { db } from '../../../database/mysql/mod.ts';
import { toDatabaseHandle } from '../../../database/shared/types.ts';
import { runChirperCli } from './cli.ts';

async function warmMysqlCachingSha2Password(): Promise<void> {
  const uri = Deno.env.get('MYSQL_URI') ?? Deno.env.get('DATABASE_URL');
  let url: URL | null = null;
  if (uri) {
    url = new URL(uri.trim());
  } else {
    const parsed = getMysqlConfigFromEnv();
    if (parsed) {
      const auth = parsed.password
        ? `${encodeURIComponent(parsed.username)}:${encodeURIComponent(parsed.password)}`
        : encodeURIComponent(parsed.username);
      url = new URL(`mysql://${auth}@${parsed.hostname}:${parsed.port ?? 3306}/${parsed.db}`);
    }
  }
  if (!url) return;

  url.searchParams.set('allowPublicKeyRetrieval', 'true');
  const conn = await createConnection(url.toString());
  try {
    await conn.query('SELECT 1');
  } finally {
    await conn.end();
  }
}

if (import.meta.main) {
  if ((Deno.args[0] ?? 'serve').trim() === 'migrate') {
    await warmMysqlCachingSha2Password();
  }

  await runChirperCli(() => Promise.resolve(toDatabaseHandle(db)), 'mysql');
}
