/**
 * S5Workers Service — NetScript `@netscript/service` + `@netscript/plugin-workers-core` runtime.
 */

import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';

import { createMemoryS5WorkersRepository } from './adapters/memory-s-5-workers-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';
import {
  CpuPayloadSchema,
  IoPayloadSchema,
  parsePositiveInt,
  startS5Runtime,
} from './worker-runner.ts';

await configureLogging({ level: 'warning' });

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

const port = parsePositiveInt(Deno.env.get('PORT'), 8000);
const router = createRouter(createMemoryS5WorkersRepository(), createRecordActivityPublisher());
const runtime = startS5Runtime();

await createService(router, {
  name: 's5-workers',
  version: '1.0.0',
  port,
})
  .withHealth()
  .route('get', '/up', () => json({ ok: true, workerMode: runtime.workerMode }))
  .route('post', '/jobs/cpu', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = CpuPayloadSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return json({ code: 'VALIDATION_ERROR', message: parsed.error.message }, 422);
    }
    try {
      return json(await runtime.runCpu(parsed.data));
    } catch (err) {
      return json(
        { code: 'WORKER_ERROR', message: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  })
  .route('post', '/jobs/io', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = IoPayloadSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return json({ code: 'VALIDATION_ERROR', message: parsed.error.message }, 422);
    }
    try {
      return json(await runtime.runIo(parsed.data));
    } catch (err) {
      return json(
        { code: 'WORKER_ERROR', message: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  })
  .route('get', '/stats', () => json(runtime.stats()))
  .onShutdown(async () => {
    await runtime.close();
  })
  .serve({ port, hostname: '0.0.0.0' });
