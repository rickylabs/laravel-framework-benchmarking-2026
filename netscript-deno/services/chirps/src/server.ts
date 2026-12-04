/**
 * Shared Chirper HTTP service bootstrapper parameterized by database handle.
 *
 * @module
 */

import type { ChirperDatabaseHandle } from '@netscript-deno/database';
import { configureLogging, type LogLevel } from '@netscript/logger';
import { createService, type RunningService } from '@netscript/service';
import { createPrismaChirpsRepository } from './adapters/prisma-chirps-repository.ts';
import { createRouter } from './router.ts';

const VALID_LOG_LEVELS = new Set<LogLevel>([
  'trace',
  'debug',
  'info',
  'warning',
  'error',
  'fatal',
]);

/** Resolve @netscript/logger LogLevel from NETSCRIPT_LOG_LEVEL or LOG_LEVEL. */
export function resolveLogLevel(): LogLevel {
  const raw = (Deno.env.get('NETSCRIPT_LOG_LEVEL') ?? Deno.env.get('LOG_LEVEL') ?? 'info')
    .trim()
    .toLowerCase();
  const normalized = raw === 'warn' ? 'warning' : raw;
  return VALID_LOG_LEVELS.has(normalized as LogLevel) ? normalized as LogLevel : 'info';
}

/** Configure logging and start the Chirper NetScript HTTP/oRPC service. */
export async function startChirperServer(db: ChirperDatabaseHandle): Promise<RunningService> {
  await configureLogging({
    level: resolveLogLevel(),
    format: Deno.env.get('APP_ENV') === 'production' ? 'json' : 'text',
  });

  const repository = createPrismaChirpsRepository(db.client);
  const router = createRouter(repository);
  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);

  return await createService(router, { name: 'chirper', version: '1.0.0' })
    .withLogger({ skipPaths: ['/up', '/health', '/health/live', '/health/ready'] })
    .withDatabase(db.client, db.client)
    .withOpenAPI({
      title: 'Chirper API',
      description: `NetScript v0.0.11-canary.2 Chirper Benchmark API (${db.provider})`,
    })
    .withDocs()
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
    .withHealth()
    .route('get', '/up', (c) => c.text('ok', 200))
    .onShutdown(async () => {
      await db.disconnect();
    })
    .serve({ port, hostname: '0.0.0.0' });
}
