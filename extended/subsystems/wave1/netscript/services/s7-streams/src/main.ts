/**
 * S7Streams Service — NetScript `@netscript/service` + `@netscript/plugin-streams-core` SSE fan-out.
 */

import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';

import { createMemoryS7StreamsRepository } from './adapters/memory-s-7-streams-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';
import {
  parsePositiveInt,
  PublishInputSchema,
  RevokeInputSchema,
  startS7Runtime,
} from './stream-runner.ts';

await configureLogging({ level: 'warning' });

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

const port = parsePositiveInt(Deno.env.get('PORT'), 8000);
const router = createRouter(createMemoryS7StreamsRepository(), createRecordActivityPublisher());
const runtime = await startS7Runtime();

await createService(router, {
  name: 's7-streams',
  version: '1.0.0',
  port,
})
  .withHealth()
  .route('get', '/up', () => json({ ok: true }))
  .route('get', '/stream', async (c) => {
    const res = await runtime.openStream(c.req.raw);
    return res ?? json({ code: 'UNAUTHORIZED' }, 401);
  })
  .route('post', '/publish', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = PublishInputSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return json({ code: 'VALIDATION_ERROR', message: parsed.error.message }, 422);
    }
    return json(runtime.publish(parsed.data.count, parsed.data.payload));
  })
  .route('post', '/revoke', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = RevokeInputSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return json({ code: 'VALIDATION_ERROR', message: parsed.error.message }, 422);
    }
    return json(await runtime.revoke(parsed.data.token));
  })
  .route('get', '/stats', () => json(runtime.stats()))
  .onShutdown(async () => {
    await runtime.close();
  })
  .serve({ port, hostname: '0.0.0.0' });
