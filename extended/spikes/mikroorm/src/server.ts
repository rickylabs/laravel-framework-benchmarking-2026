/**
 * MikroORM v7 Spike HTTP Server (`@netscript/service`) + Migrate CLI runner.
 *
 * Supports:
 *   SPIKE_MODE=s9|chirper
 *   ORM_MODE=uow|lean
 *   CLI arg: `migrate` | `serve` (default `serve`)
 */

import { configureLogging, createLogger, type LogLevel } from '@netscript/logger';
import { createService } from '@netscript/service';
import type { AbstractSqlDriver } from '@mikro-orm/sql';
import { createMikroOrmChirperRepository } from './chirper-repository.ts';
import { createChirperRouter } from './contract.chirper.ts';
import { AuthorChirper, ChirpChirper } from './entities.chirper.ts';
import { getS9Entities } from './entities.s9.ts';
import { runMigrateAndSeed } from './migrate.ts';
import { createSpikeOrm } from './orm-factory.ts';
import { createMikroOrmS9Repository } from './s9-repository.ts';
import {
  type DbEngine,
  parseOrmMode,
  parsePoolSize,
  parseSpikeMode,
  resolveConnectionString,
} from './types.ts';

const logger = createLogger('spike-mikroorm-server');
const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;
const VALID_LOG_LEVELS = new Set<LogLevel>([
  'trace',
  'debug',
  'info',
  'warning',
  'error',
  'fatal',
]);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function parsePositiveInt(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function resolveLogLevel(defaultLevel: LogLevel): LogLevel {
  const raw = (Deno.env.get('NETSCRIPT_LOG_LEVEL') ?? Deno.env.get('LOG_LEVEL') ?? defaultLevel)
    .trim()
    .toLowerCase();
  const normalized = raw === 'warn' ? 'warning' : raw;
  return VALID_LOG_LEVELS.has(normalized as LogLevel) ? normalized as LogLevel : defaultLevel;
}

export async function runSpikeCli(
  engine: DbEngine,
  driver: new (...args: never[]) => AbstractSqlDriver,
): Promise<void> {
  const subcommand = (Deno.args[0] ?? 'serve').trim().toLowerCase();
  const spikeMode = parseSpikeMode(Deno.env.get('SPIKE_MODE'));
  const ormMode = parseOrmMode(Deno.env.get('ORM_MODE'));
  const defaultLevel: LogLevel = subcommand === 'migrate' ? 'info' : 'warning';
  await configureLogging({
    level: resolveLogLevel(defaultLevel),
    format: Deno.env.get('APP_ENV') === 'production' ? 'json' : 'text',
  });

  const connectionString = resolveConnectionString(engine);
  const poolSize = parsePoolSize(
    Deno.env.get('DB_MAX_CONNECTIONS') ?? Deno.env.get('DB_POOL_SIZE'),
    20,
  );
  const port = parsePositiveInt(Deno.env.get('PORT'), 8000);

  const entities = spikeMode === 'chirper'
    ? [AuthorChirper, ChirpChirper]
    : [...getS9Entities(engine)];

  const orm = await createSpikeOrm({
    engine,
    driver,
    clientUrl: connectionString,
    entities,
    poolSize: subcommand === 'migrate' ? 2 : poolSize,
    ormMode,
  });

  if (subcommand === 'migrate') {
    try {
      const counts = await runMigrateAndSeed(engine, spikeMode, orm);
      console.log(JSON.stringify({ ok: true, engine, spikeMode, ...counts }));
    } finally {
      await orm.close(true);
    }
    return;
  }

  if (spikeMode === 'chirper') {
    const repo = createMikroOrmChirperRepository(ormMode, orm);
    const router = createChirperRouter(repo);
    await createService(router, {
      name: 'chirper',
      version: '1.0.0',
      port,
    })
      .withLogger({ skipPaths: ['/up', '/health', '/health/live', '/health/ready'] })
      .withOpenAPI({
        title: 'Chirper API (MikroORM v7 Spike)',
        description: `NetScript Chirper Benchmark API (${engine}, ${ormMode})`,
      })
      .withDocs()
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .withHealth()
      .route('get', '/up', (c) => c.text('ok', 200))
      .onShutdown(async () => {
        await repo.close();
      })
      .serve({ port, hostname: '0.0.0.0' });
    return;
  }

  // Track S9 HTTP surface matching `services/s9-orm/src/server.ts`
  const repo = createMikroOrmS9Repository(engine, ormMode, orm);
  const fail = (route: string, err: unknown): Response => {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`S9 request error [${route}]: ${msg}`, {
      route,
      engine,
      ormMode,
      error: msg,
    });
    return jsonResponse({ error: 'internal_error' }, 500);
  };

  await createService({}, {
    name: 's9-orm-mikroorm',
    version: '1.0.0',
    port,
  })
    .withHealth()
    .route('get', '/up', () => jsonResponse({ ok: true, engine, ormMode, orm: 'mikroorm-7.2.13' }))
    .route('get', '/orm/pk/:id', async (c) => {
      try {
        const id = Number(c.req.param('id'));
        if (!Number.isInteger(id) || id < 1) {
          return jsonResponse({ error: 'not_found' }, 404);
        }
        const chirp = await repo.getPk(id);
        return chirp ? jsonResponse(chirp) : jsonResponse({ error: 'not_found' }, 404);
      } catch (err) {
        return fail('GET /orm/pk/:id', err);
      }
    })
    .route('get', '/orm/page', async (c) => {
      try {
        const page = parsePositiveInt(c.req.query('page'), 1);
        return jsonResponse(await repo.getPage(page, 50));
      } catch (err) {
        return fail('GET /orm/page', err);
      }
    })
    .route('post', '/orm/bulk', async (c) => {
      try {
        let count = 100;
        const text = await c.req.text();
        if (text.trim().length > 0) {
          const payload = JSON.parse(text) as { count?: number };
          const parsed = Number(payload.count);
          if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000) {
            count = parsed;
          }
        }
        const inserted = await repo.bulkInsert(count);
        return jsonResponse({ inserted }, 201);
      } catch (err) {
        return fail('POST /orm/bulk', err);
      }
    })
    .route('get', '/orm/jsonb', async (c) => {
      try {
        const category = c.req.query('category')?.trim() || 'tech';
        const minPriorityRaw = Number(c.req.query('minPriority') ?? 1);
        const minPriority = Number.isFinite(minPriorityRaw) ? Math.trunc(minPriorityRaw) : 1;
        return jsonResponse(await repo.findJsonb(category, minPriority, 50));
      } catch (err) {
        return fail('GET /orm/jsonb', err);
      }
    })
    .route('post', '/orm/lock/:id', async (c) => {
      try {
        const id = Number(c.req.param('id'));
        if (!Number.isInteger(id) || id < 1) {
          return jsonResponse({ error: 'not_found' }, 404);
        }
        const updated = await repo.lockIncrement(id);
        return updated ? jsonResponse(updated) : jsonResponse({ error: 'not_found' }, 404);
      } catch (err) {
        return fail('POST /orm/lock/:id', err);
      }
    })
    .onShutdown(async () => {
      await repo.close();
    })
    .serve({ port, hostname: '0.0.0.0' });
}
