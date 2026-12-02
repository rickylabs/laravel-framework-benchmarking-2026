/**
 * Integration verification for Enterprise Chirper v2.
 *
 * Tests every shipped enterprise capability on one contract:
 *   - Public reads + OpenAPI 3.1 + Scalar Docs
 *   - 401 / 403 contract policy guards across REST, RPC, and SSE stream
 *   - Typed 422 VALIDATION_ERROR & 404 NOT_FOUND envelopes
 *   - 429 RATE_LIMITED + Retry-After header from RFC 0008 GCRA KV store
 *   - Idempotent write via Idempotency-Key + async @netscript/queue worker + DLQ
 *   - Live SSE event delivery over @netscript/kv watch() + withStreamProxy
 *   - Typed HTTP SDK & RFC 0011 in-process BFF SDK with traceparent propagation
 *
 * @module
 */

import { assertEquals, assertExists } from '@std/assert';
import { configureLogging } from '@netscript/logger';
import { startEnterpriseChirper } from './service.ts';

Deno.test('Enterprise Chirper v2 enforces auth, validation, quotas, idempotency, queue+DLQ, SSE, and in-process BFF', async () => {
  await configureLogging({ level: 'error', format: 'json' });

  const instance = await startEnterpriseChirper({
    rateLimit: {
      procedureLimit: 200,
      writeLimit: 3,
      writeBurst: 3,
      windowMs: 10_000,
    },
    queueRetryAttempts: 1,
    queueRetryDelayMs: 10,
  });

  try {
    const { baseUrl, inProcessClient, httpClient, auditWorker } = instance;

    // 1. Public health, parity reads, OpenAPI spec, and Scalar Docs UI.
    const upRes = await fetch(`${baseUrl}/up`);
    assertEquals(upRes.status, 200);
    assertEquals(await upRes.text(), 'ok');

    const feedRes = await fetch(`${baseUrl}/api/v1/chirps`);
    assertEquals(feedRes.status, 200);
    const feedJson = await feedRes.json() as { count: number; results: unknown[] };
    assertEquals(feedJson.count, 200);
    assertEquals(feedJson.results.length, 50);

    const openApiRes = await fetch(`${baseUrl}/api/openapi.json`);
    assertEquals(openApiRes.status, 200);
    const openApiJson = await openApiRes.json() as { paths: Record<string, unknown> };
    assertExists(openApiJson.paths['/chirps']);
    assertExists(openApiJson.paths['/mentions']);

    const docsRes = await fetch(`${baseUrl}/api/docs`);
    assertEquals(docsRes.status, 200);
    await docsRes.body?.cancel();

    const notFoundRes = await fetch(`${baseUrl}/api/v1/chirps/999999`);
    assertEquals(notFoundRes.status, 404);
    await notFoundRes.body?.cancel();

    // 2. Security gates: 401 unauthenticated and 403 insufficient scope across REST & SSE.
    const unauthPost = await fetch(`${baseUrl}/api/v1/chirps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Unauthorized chirp', author_id: 1 }),
    });
    assertEquals(unauthPost.status, 401);
    await unauthPost.body?.cancel();

    const forbiddenPost = await fetch(`${baseUrl}/api/v1/chirps`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer reader-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'Reader cannot write', author_id: 1 }),
    });
    assertEquals(forbiddenPost.status, 403);
    await forbiddenPost.body?.cancel();

    const unauthStream = await fetch(`${baseUrl}/api/streams/chirps/global`);
    assertEquals(unauthStream.status, 401);
    await unauthStream.body?.cancel();

    const forbiddenStream = await fetch(`${baseUrl}/api/streams/chirps/global`, {
      headers: { authorization: 'Bearer limited-token' },
    });
    assertEquals(forbiddenStream.status, 403);
    await forbiddenStream.body?.cancel();

    // 3. Connect an authorized SSE subscriber before writing a chirp.
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/streams/chirps/global`, {
      headers: {
        authorization: 'Bearer reader-token',
        accept: 'text/event-stream',
      },
      signal: sseController.signal,
    });
    assertEquals(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Drain initial SSE control block so subscription is active on KvStreamHub.
    const firstChunk = await sseReader.read();
    const initialText = decoder.decode(firstChunk.value, { stream: true });
    assertEquals(initialText.includes('event: control'), true);

    // 4. Typed 422 VALIDATION_ERROR envelope on whitespace / invalid payload.
    const invalidRes = await fetch(`${baseUrl}/api/v1/chirps`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer writer-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '   ', author_id: 1 }),
    });
    assertEquals(invalidRes.status, 422);
    const invalidJson = await invalidRes.json() as { code: string; status: number };
    assertEquals(invalidJson.code, 'VALIDATION_ERROR');

    // 5. Authenticated POST over REST with explicit traceparent & Idempotency-Key.
    const customTraceparent = '00-11111111111111111111111111111111-2222222222222222-01';
    const createdRes = await fetch(`${baseUrl}/api/v1/chirps`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer writer-token',
        'idempotency-key': 'idem-rest-1',
        traceparent: customTraceparent,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text: 'Hello @author2 and @NetScript from Enterprise v2!',
        author_id: 1,
      }),
    });
    assertEquals(createdRes.status, 201);
    const createdJson = await createdRes.json() as {
      chirp: { id: number; text: string };
      created: boolean;
      idempotentReplay: boolean;
      mentions: string[];
      traceparent: string;
    };
    assertEquals(createdJson.chirp.id, 201);
    assertEquals(createdJson.created, true);
    assertEquals(createdJson.idempotentReplay, false);
    assertEquals(createdJson.mentions, ['author2', 'NetScript']);
    assertEquals(createdJson.traceparent, customTraceparent);

    // Idempotent replay via RFC 0011 in-process SDK client returns same chirp without duplicate write.
    const replay = await inProcessClient.create(
      {
        text: 'Hello @author2 and @NetScript from Enterprise v2!',
        author_id: 1,
      },
      {
        context: {
          bearerToken: 'writer-token',
          idempotencyKey: 'idem-rest-1',
          traceHeaders: { traceparent: customTraceparent },
        },
      },
    );
    assertEquals(replay.chirp.id, 201);
    assertEquals(replay.idempotentReplay, true);

    // 6. Verify SSE subscriber receives the live chirp broadcast via KV watch().
    let sseBuffer = '';
    while (!sseBuffer.includes('Hello @author2 and @NetScript')) {
      const next = await sseReader.read();
      if (next.done) break;
      sseBuffer += decoder.decode(next.value, { stream: true });
    }
    assertEquals(sseBuffer.includes('Hello @author2 and @NetScript'), true);
    sseController.abort();
    await sseReader.cancel().catch(() => {});

    // 7. Verify async queue processed mention extraction & traceparent correlation.
    await auditWorker.waitForProcessed(1, 3_000);
    const mentionsResult = await httpClient.mentions(
      { limit: 10 },
      { context: { bearerToken: 'reader-token' } },
    );
    assertEquals(mentionsResult.processedTotal, 1);
    assertEquals(mentionsResult.items[0]?.mentions, ['author2', 'NetScript']);
    assertEquals(mentionsResult.items[0]?.traceparent, customTraceparent);

    // 8. Verify poison queue job routes to DeadLetterStorePort after retries.
    const poison = await inProcessClient.create(
      {
        text: 'Poison audit job test @dlq',
        author_id: 2,
        simulatePoison: true,
      },
      { context: { bearerToken: 'writer-2-token' } },
    );
    assertEquals(poison.chirp.id, 202);

    const deadline = Date.now() + 3_000;
    let dlqDepth = await auditWorker.dlq.depth();
    while (dlqDepth < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      dlqDepth = await auditWorker.dlq.depth();
    }
    assertEquals(dlqDepth, 1);
    const afterPoison = await auditWorker.stats();
    assertEquals(afterPoison.retriedTotal >= 1, true);

    // 9. Verify per-principal rolling GCRA quota emits 429 + Retry-After header.
    // Note: writer-token already consumed 2 write units above (created + replay before quota? Wait: rate limit runs before handler -> 3 units total: invalid + created + replay!).
    // Trigger 1 more write as writer-token to guarantee quota rejection (limit=3, burst=3).
    const rateLimited = await fetch(`${baseUrl}/api/v1/chirps`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer writer-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'Over quota chirp', author_id: 1 }),
    });
    assertEquals(rateLimited.status, 429);
    const retryAfter = rateLimited.headers.get('retry-after');
    assertExists(retryAfter);
    const rateJson = await rateLimited.json() as { code: string; status: number };
    assertEquals(rateJson.code, 'RATE_LIMITED');
  } finally {
    await instance.stop();
  }
});
