/**
 * Wave F1 Track S9 HTTP Server (`@netscript/service`) + Migrate CLI runner.
 *
 * Switches cleanly across:
 *   DB_ENGINE=postgres|mysql
 *   ORM_MODE=prisma|raw
 */

import { configureLogging, createLogger } from '@netscript/logger';
import { createService } from '@netscript/service';
import { createMemoryS9OrmRepository } from './adapters/memory-s-9-orm-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { runMigrateAndSeed } from './migrate.ts';
import { createPgFastRepository } from './orm-pg-fast.ts';
import { createPrismaRepository } from './orm-prisma.ts';
import { createRawRepository } from './orm-raw.ts';
import { createRouter } from './router.ts';
import {
  type DbEngine,
  parseOrmMode,
  parsePoolSize,
  resolveConnectionString,
  type S9PrismaClient,
  type S9Repository,
} from './types.ts';

const logger = createLogger('wave1-s9-server');

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function parsePositiveInt(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export async function runS9Cli(
  engine: DbEngine,
  getPrismaClient: () => Promise<S9PrismaClient>,
): Promise<void> {
  const subcommand = Deno.args[0]?.trim().toLowerCase();
  const defaultLevel = subcommand === 'migrate' ? 'info' : 'warning';
  const rawLevel = Deno.env.get('LOG_LEVEL')?.trim().toLowerCase();
  const level = rawLevel === 'warn'
    ? 'warning'
    : (rawLevel === 'debug' || rawLevel === 'info' || rawLevel === 'warning' ||
        rawLevel === 'error')
    ? rawLevel
    : defaultLevel;
  await configureLogging({ level });

  const connectionString = resolveConnectionString(engine);

  if (subcommand === 'migrate') {
    await runMigrateAndSeed(engine, connectionString);
    return;
  }

  const ormMode = parseOrmMode(Deno.env.get('ORM_MODE'));
  const poolSize = parsePoolSize(
    Deno.env.get('DB_MAX_CONNECTIONS') ?? Deno.env.get('DB_POOL_SIZE'),
    20,
  );
  const port = parsePositiveInt(Deno.env.get('PORT'), 8000);

  if (ormMode === 'pg-fast' && engine !== 'postgres') {
    throw new Error('ORM_MODE=pg-fast is only supported for DB_ENGINE=postgres');
  }

  const repo: S9Repository = ormMode === 'pg-fast'
    ? createPgFastRepository(connectionString, poolSize)
    : ormMode === 'raw'
    ? createRawRepository(engine, connectionString, poolSize)
    : createPrismaRepository(engine, await getPrismaClient());

  const router = createRouter(createMemoryS9OrmRepository(), createRecordActivityPublisher());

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

  await createService(router, {
    name: 's9-orm',
    version: '1.0.0',
    port,
  })
    .withHealth()
    .route('get', '/up', () => jsonResponse({ ok: true, engine, ormMode }))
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
