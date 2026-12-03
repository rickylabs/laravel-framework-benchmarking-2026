import { notFound } from '@netscript/contracts';
import { configureLogging, type LogLevel } from '@netscript/logger';
import { createService, type Database } from '@netscript/service';
import { ChirpsV1 } from './contracts/chirps.ts';
import { runMigrateAndSeed } from './migrate.ts';
import { createDb } from './prisma/db.ts';
import { createPrisma8ChirpsRepository } from './repository.ts';

const VALID_LOG_LEVELS = new Set<LogLevel>([
  'trace',
  'debug',
  'info',
  'warning',
  'error',
  'fatal',
]);

function resolveLogLevel(): LogLevel {
  const raw = (Deno.env.get('NETSCRIPT_LOG_LEVEL') ?? Deno.env.get('LOG_LEVEL') ?? 'info')
    .trim()
    .toLowerCase();
  const normalized = raw === 'warn' ? 'warning' : raw;
  return VALID_LOG_LEVELS.has(normalized as LogLevel) ? normalized as LogLevel : 'info';
}

function resolveConnectionString(): string {
  const raw = Deno.env.get('DATABASE_URL') ?? Deno.env.get('POSTGRES_URI');
  if (raw && raw.trim().length > 0) return raw.trim();
  return 'postgresql://postgres:postgres@127.0.0.1:5432/chirper';
}

function parsePoolSize(raw: string | undefined, fallback = 20): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 256 ? Math.trunc(n) : fallback;
}

export async function main(): Promise<void> {
  const subcommand = Deno.args[0]?.trim().toLowerCase();
  const connectionString = resolveConnectionString();

  if (subcommand === 'migrate') {
    await configureLogging({ level: 'info' });
    await runMigrateAndSeed(connectionString);
    return;
  }

  await configureLogging({
    level: resolveLogLevel(),
    format: Deno.env.get('APP_ENV') === 'production' ? 'json' : 'text',
  });

  const poolSize = parsePoolSize(Deno.env.get('DB_MAX_CONNECTIONS'), 20);
  const db = createDb(connectionString, poolSize);
  const healthPlan = db.raw.sql`SELECT 1 AS ok`.returnsRow({ ok: 'pg/int4@1' }).build();
  const healthDb: Database = {
    $queryRaw: () => db.query(healthPlan).toArray(),
  };

  const repository = createPrisma8ChirpsRepository(db);
  const router = {
    v1: {
      chirps: {
        list: ChirpsV1.list.handler(async ({ input, errors }) => {
          const pageNumber = input?.page ?? 1;
          const page = await repository.list(pageNumber);
          if (!page) {
            notFound({
              errors,
              path: ['chirps'],
              resourceId: pageNumber,
              message: `Chirps page ${pageNumber} not found`,
            });
          }
          return page;
        }),
        detail: ChirpsV1.detail.handler(async ({ input, errors }) => {
          const chirp = await repository.detail(input.id);
          if (!chirp) {
            notFound({
              errors,
              path: ['chirps'],
              resourceId: input.id,
              message: `Chirp ${input.id} not found`,
            });
          }
          return chirp;
        }),
      },
    },
  };

  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
  await createService(router, { name: 'chirper', version: '1.0.0' })
    .withLogger({ skipPaths: ['/up', '/health', '/health/live', '/health/ready'] })
    .withDatabase(healthDb, healthDb)
    .withOpenAPI({
      title: 'Chirper API',
      description: 'NetScript Chirper Benchmark API (Prisma 8 @prisma/orm-postgres)',
    })
    .withDocs()
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
    .withHealth()
    .route('get', '/up', (c) => c.text('ok', 200))
    .onShutdown(async () => {
      await db.close();
    })
    .serve({ port, hostname: '0.0.0.0' });
}

if (import.meta.main) {
  await main();
}
