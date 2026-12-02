import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';
import { Pool } from 'pg';
import { ensureS3PostgresSchema } from './pg-store.ts';
import { createS3Orchestrator } from './saga-runner.ts';
import { createMemoryS3SagasRepository } from './adapters/memory-s-3-sagas-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';

function resolveLogLevel(): 'debug' | 'info' | 'warning' | 'error' {
  const raw = (Deno.env.get('LOG_LEVEL') ??
    (Deno.env.get('APP_ENV') === 'production' ? 'warning' : 'info')).toLowerCase();
  if (raw === 'warn') return 'warning';
  if (raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error') {
    return raw;
  }
  return 'warning';
}

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: 'text' });

  const command = Deno.env.get('WAVE3_COMMAND') ?? Deno.args[0] ?? '';
  if (command === 'migrate') {
    const databaseUrl = Deno.env.get('DATABASE_URL');
    if (databaseUrl) {
      const pool = new Pool({ connectionString: databaseUrl, max: 2 });
      await ensureS3PostgresSchema(pool);
      await pool.end();
    }
    Deno.exit(0);
  }

  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
  const backend = Deno.env.get('SAGA_BACKEND') === 'postgres' ? 'postgres' : 'kv';
  const kvPath = Deno.env.get('DENO_KV_PATH') ?? '/var/lib/wave3/s3.sqlite';
  const databaseUrl = Deno.env.get('DATABASE_URL');

  const orchestrator = await createS3Orchestrator({
    backend,
    kvPath,
    databaseUrl,
  });

  // Resume any workflows interrupted mid-flight before serving traffic.
  await orchestrator.resumeIncomplete();

  const baseRouter = createRouter(createMemoryS3SagasRepository(), createRecordActivityPublisher());

  const app = createService(baseRouter, { name: 's3-sagas', version: '1.0.0' })
    .withHealth()
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('post', '/sagas/publish', async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
      }
      const raw = (body ?? {}) as Record<string, unknown>;
      const chirpId = typeof raw.chirpId === 'string' ? raw.chirpId : '';
      if (!chirpId) {
        return c.json({ code: 'VALIDATION_ERROR', message: 'chirpId is required' }, 400);
      }
      const failStep3 = raw.failStep3 === true;
      const delayMs =
        typeof raw.delayMs === 'number' && Number.isFinite(raw.delayMs) && raw.delayMs >= 0
          ? Math.floor(raw.delayMs)
          : 0;
      const asyncMode = raw.async === true;

      const { record, statusCode } = await orchestrator.publish({
        chirpId,
        failStep3,
        delayMs,
        asyncMode,
      });
      return c.json(
        {
          sagaId: record.sagaId,
          chirpId: record.chirpId,
          status: record.status,
        },
        statusCode,
      );
    })
    .route('get', '/sagas/:id', async (c) => {
      const id = c.req.param('id') ?? '';
      const record = await orchestrator.getSaga(id);
      if (!record) {
        return c.json({ code: 'NOT_FOUND', message: `Saga ${id} not found` }, 404);
      }
      return c.json(
        {
          sagaId: record.sagaId,
          chirpId: record.chirpId,
          status: record.status,
          stepsCompleted: record.stepsCompleted,
          compensatedSteps: record.compensatedSteps,
          attempts: record.attempts,
        },
        200,
      );
    })
    .route('get', '/stats', async (c) => c.json(await orchestrator.stats(), 200))
    .onShutdown(async () => {
      await orchestrator.shutdown();
    });

  await app.serve({ port, hostname: '0.0.0.0' });
}
