/**
 * Shared Prisma `migrate deploy` + idempotent Chirper fixture seed runner.
 *
 * @module
 */

import { seedChirperFixtures } from './chirper-seed.ts';
import type { ChirperDatabaseHandle, ChirperDbProvider } from './types.ts';

function ensureProviderEnv(provider: ChirperDbProvider): void {
  if (provider === 'mysql') {
    if (!Deno.env.get('MYSQL_URI') && !Deno.env.get('DATABASE_URL')) {
      const host = Deno.env.get('MYSQL_HOST') ?? Deno.env.get('DATABASE_HOST');
      const db = Deno.env.get('MYSQL_DATABASE') ?? Deno.env.get('DATABASE_NAME');
      const user = Deno.env.get('MYSQL_USER') ?? Deno.env.get('DATABASE_USER') ?? 'root';
      const password = Deno.env.get('MYSQL_PASSWORD') ?? Deno.env.get('DATABASE_PASSWORD') ?? '';
      const port = Deno.env.get('MYSQL_PORT') ?? Deno.env.get('DATABASE_PORT') ?? '3306';
      if (host && db) {
        const auth = password
          ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
          : encodeURIComponent(user);
        Deno.env.set('MYSQL_URI', `mysql://${auth}@${host}:${port}/${db}`);
      }
    }
    return;
  }

  if (!Deno.env.get('POSTGRES_URI') && !Deno.env.get('DATABASE_URL')) {
    const host = Deno.env.get('PGHOST') ?? Deno.env.get('POSTGRES_HOST');
    const db = Deno.env.get('PGDATABASE') ?? Deno.env.get('POSTGRES_DB');
    const user = Deno.env.get('PGUSER') ?? Deno.env.get('POSTGRES_USER') ?? 'postgres';
    const password = Deno.env.get('PGPASSWORD') ?? Deno.env.get('POSTGRES_PASSWORD') ?? '';
    const port = Deno.env.get('PGPORT') ?? Deno.env.get('POSTGRES_PORT') ?? '5432';
    if (host && db) {
      const auth = password
        ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
        : encodeURIComponent(user);
      Deno.env.set('POSTGRES_URI', `postgresql://${auth}@${host}:${port}/${db}`);
    }
  }
}

/** Run `prisma migrate deploy` in `dbRoot` and idempotently seed Chirper fixtures. */
export async function runMigrateAndSeed(
  provider: ChirperDbProvider,
  dbRoot: string,
  getHandle: () => Promise<ChirperDatabaseHandle>,
): Promise<void> {
  ensureProviderEnv(provider);

  const command = new Deno.Command(Deno.execPath(), {
    cwd: dbRoot,
    args: [
      'run',
      '-A',
      '--minimum-dependency-age=0',
      'npm:prisma@^7.10.1',
      'migrate',
      'deploy',
      '--config',
      'prisma.config.ts',
    ],
    stdout: 'inherit',
    stderr: 'inherit',
  });

  const result = await command.output();
  if (!result.success) {
    throw new Error(`Prisma migrate deploy failed for ${provider} with code ${result.code}`);
  }

  const handle = await getHandle();
  try {
    const client = await handle.getClient();
    const counts = await seedChirperFixtures(client, provider);
    console.log(`Ready (${provider}): ${counts.authors} authors, ${counts.chirps} chirps.`);
  } finally {
    await handle.disconnect();
  }
}
