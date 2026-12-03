import { oc } from '@orpc/contract';
import { implement } from '@orpc/server';
import { configureLogging, createLogger } from '@netscript/logger';
import { createService } from '@netscript/service';
import { z } from 'zod';
import { runMigrateAndSeed } from './migrate.ts';
import { createPrisma8Repository } from './orm-prisma8.ts';
import { createDb } from './prisma/db.ts';
import {
  parseBulkMode,
  parsePoolSize,
  resolveConnectionString,
} from './types.ts';

const logger = createLogger('spike-s9-prisma8');
const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function parsePositiveInt(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

const healthContract = oc
  .route({ method: 'GET', path: '/v1/health' })
  .output(z.object({ ok: z.boolean() }));

const appContract = {
  v1: {
    s9Orm: {
      health: healthContract,
    },
  },
};

const os = implement(appContract);
const router = os.router({
  v1: {
    s9Orm: {
      health: os.v1.s9Orm.health.handler(() => ({ ok: true })),
    },
  },
});

export async function main(): Promise<void> {
  const subcommand = Deno.args[0]?.trim().toLowerCase();
  const defaultLevel = subcommand === 'migrate' ? 'info' : 'warning';
  const rawLevel = Deno.env.get('LOG_LEVEL')?.trim().toLowerCase();
  const level = rawLevel === 'warn'
    ? 'warning'
    : (rawLevel === 'debug' || rawLevel === 'info' || rawLevel === 'warning' || rawLevel === 'error')
    ? rawLevel
    : defaultLevel;
  await configureLogging({ level });

  const connectionString = resolveConnectionString();
  if (subcommand === 'migrate') {
    await runMigrateAndSeed(connectionString);
    return;
  }

  const poolSize = parsePoolSize(
    Deno.env.get('DB_MAX_CONNECTIONS') ?? Deno.env.get('DB_POOL_SIZE'),
    20,
  );
  const bulkMode = parseBulkMode(Deno.env.get('ORM_BULK_MODE'));
  const port = parsePositiveInt(Deno.env.get('PORT'), 8000);

  const db = createDb(connectionString, poolSize);
  const repo = createPrisma8Repository(db, bulkMode);

  const fail = (route: string, err: unknown): Response => {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`S9 Prisma 8 request error [${route}]: ${msg}`, { route, bulkMode, error: msg });
    return jsonResponse({ error: 'internal_error' }, 500);
  };

  await createService(router, {
    name: 'spike-s9-prisma8',
    version: '1.0.0',
    port,
  })
    .withHealth()
    .route('get', '/up', () => jsonResponse({ ok: true, engine: 'postgres', orm: 'prisma8', bulkMode }))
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

if (import.meta.main) {
  await main();
}
