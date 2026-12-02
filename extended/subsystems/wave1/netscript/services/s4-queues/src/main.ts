/**
 * S4Queues Service — NetScript `@netscript/service` + `@netscript/queue` runtime.
 */

import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';

import { createMemoryS4QueuesRepository } from './adapters/memory-s-4-queues-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { EnqueueInputSchema, parsePositiveInt, startS4Runtime } from './queue-runner.ts';
import { createRouter } from './router.ts';

await configureLogging({ level: 'warning' });

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

const port = parsePositiveInt(Deno.env.get('PORT'), 8000);
const router = createRouter(createMemoryS4QueuesRepository(), createRecordActivityPublisher());
const runtime = await startS4Runtime();

await createService(router, {
  name: 's4-queues',
  version: '1.0.0',
  port,
})
  .withHealth()
  .route(
    'get',
    '/up',
    () => json({ ok: true, backend: runtime.backend, provider: runtime.provider }),
  )
  .route('post', '/enqueue', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 422);
    }
    const parsed = EnqueueInputSchema.safeParse(body);
    if (!parsed.success) {
      return json({ code: 'VALIDATION_ERROR', message: parsed.error.message }, 422);
    }
    const result = await runtime.enqueue(parsed.data);
    return json(result, 202);
  })
  .route('get', '/stats', async () => json(await runtime.stats()))
  .route('get', '/dlq', async () => json(await runtime.dlq()))
  .onShutdown(async () => {
    await runtime.close();
  })
  .serve({ port, hostname: '0.0.0.0' });
