/**
 * Extended NetScript Enterprise Benchmark (Workload E4):
 * Enterprise Chirper v2 mixed realistic workload over HTTP REST + RFC 0011 In-Process BFF.
 *
 * Traffic mix (exact 60 / 15 / 15 / 10 distribution):
 *   - 60% Feed reads (`GET /api/v1/chirps?page=1..4`)
 *   - 15% Detail reads (`GET /api/v1/chirps/{id}`)
 *   - 15% Auth POST + GCRA quota + Idempotency-Key + @netscript/queue audit + KV watch() SSE fan-out
 *   - 10% Guard/validation/quota rejections (`401`, `403`, `422 VALIDATION_ERROR`, `429 RATE_LIMITED`)
 *
 * Usage:
 *   deno run -A --unstable-kv --unstable-no-legacy-abort enterprise-workload-bench.ts \
 *     [--requests 2000] [--concurrency 16] [--sse-subscribers 20] [--out results.json]
 *
 * @module
 */

import { assertEquals } from '@std/assert';
import { parseArgs } from '@std/cli/parse-args';
import { configureLogging } from '@netscript/logger';
import { startEnterpriseChirper } from './enterprise-chirper/service.ts';
import { emitBenchmarkResult, parseIntFlag, summarizeLatencies } from './shared/stats.ts';

type CategoryName = 'feedReads' | 'detailReads' | 'authWrites' | 'guardRejections';

interface SseCollector {
  readonly stop: () => Promise<{ readonly deliveredFrames: number; readonly latenciesMs: number[] }>;
}

async function connectSseSubscribers(
  baseUrl: string,
  subscriberCount: number,
): Promise<SseCollector> {
  const controller = new AbortController();
  const latenciesMs: number[] = [];
  let deliveredFrames = 0;
  let readyCount = 0;
  let resolveReady!: () => void;
  const allReady = new Promise<void>((res) => {
    resolveReady = res;
  });

  if (subscriberCount <= 0) {
    resolveReady();
  }

  const tasks = Array.from({ length: subscriberCount }, async () => {
    const res = await fetch(`${baseUrl}/api/streams/chirps/global`, {
      headers: {
        authorization: 'Bearer reader-token',
        accept: 'text/event-stream',
      },
      signal: controller.signal,
    });
    if (res.status !== 200 || !res.body) {
      throw new Error(`Expected SSE 200 for subscriber, got ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let markedReady = false;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = 'message';
          let dataLine = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }

          if (eventName === 'control' && !markedReady) {
            markedReady = true;
            readyCount++;
            if (readyCount >= subscriberCount) resolveReady();
          } else if (eventName === 'data' && dataLine) {
            const items = JSON.parse(dataLine) as { value?: { publishedAtMs?: number } }[];
            for (const item of items) {
              deliveredFrames++;
              if (typeof item.value?.publishedAtMs === 'number') {
                latenciesMs.push(Math.max(0, Date.now() - item.value.publishedAtMs));
              }
            }
          }
          sep = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  await Promise.race([
    allReady,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Timed out connecting E4 SSE subscribers')), 5_000)
    ),
  ]);

  return {
    stop: async () => {
      controller.abort();
      await Promise.allSettled(tasks);
      return { deliveredFrames, latenciesMs };
    },
  };
}

function classifySlot(slot: number): CategoryName {
  if (slot < 60) return 'feedReads';
  if (slot < 75) return 'detailReads';
  if (slot < 90) return 'authWrites';
  return 'guardRejections';
}

const WRITER_TOKENS: readonly string[] = [
  'writer-token',
  ...Array.from({ length: 31 }, (_, idx) => `writer-${idx + 2}-token`),
];

function makeTraceparent(index: number): string {
  const hex = index.toString(16).padStart(16, '0');
  return `00-abcdef1234567890${hex}-${hex}-01`;
}

async function runHttpPass(options: {
  readonly baseUrl: string;
  readonly requests: number;
  readonly concurrency: number;
  readonly runTag: string;
}) {
  const latenciesAll: number[] = new Array(options.requests);
  const byCategory: Record<CategoryName, number[]> = {
    feedReads: [],
    detailReads: [],
    authWrites: [],
    guardRejections: [],
  };
  const statusCounts: Record<number, number> = {};
  let unexpectedFailures = 0;
  let writeCount = 0;
  let cursor = 0;

  // Exhaust `quota-token`'s 1-request GCRA allowance once before timing so slots 97..99
  // consistently measure RFC 0008 rate-limit rejection path.
  const preQuota = await fetch(`${options.baseUrl}/api/v1/chirps`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer quota-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ text: 'Quota warmup chirp', author_id: 1 }),
  });
  await preQuota.body?.cancel();

  const tStart = performance.now();
  const workers = Array.from({ length: Math.min(options.concurrency, options.requests) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= options.requests) break;
      const slot = i % 100;
      const category = classifySlot(slot);
      const t0 = performance.now();
      let actualStatus = 0;
      let expectedStatus = 200;

      if (category === 'feedReads') {
        const page = (i % 4) + 1;
        const res = await fetch(`${options.baseUrl}/api/v1/chirps?page=${page}`);
        actualStatus = res.status;
        expectedStatus = 200;
        await res.arrayBuffer();
      } else if (category === 'detailReads') {
        const id = (i % 200) + 1;
        const res = await fetch(`${options.baseUrl}/api/v1/chirps/${id}`);
        actualStatus = res.status;
        expectedStatus = 200;
        await res.arrayBuffer();
      } else if (category === 'authWrites') {
        const token = WRITER_TOKENS[i % WRITER_TOKENS.length]!;
        const authorId = (i % 10) + 1;
        const mentionTarget = ((i + 1) % 10) + 1;
        const res = await fetch(`${options.baseUrl}/api/v1/chirps`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'idempotency-key': `${options.runTag}-http-${i}`,
            traceparent: makeTraceparent(i + 1),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text: `Enterprise E4 chirp ${i} @author${mentionTarget}`,
            author_id: authorId,
          }),
        });
        actualStatus = res.status;
        expectedStatus = 201;
        await res.arrayBuffer();
        if (actualStatus === 201) writeCount++;
      } else if (slot < 93) {
        const res = await fetch(`${options.baseUrl}/api/v1/chirps`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Unauthenticated chirp', author_id: 1 }),
        });
        actualStatus = res.status;
        expectedStatus = 401;
        await res.arrayBuffer();
      } else if (slot < 95) {
        const res = await fetch(`${options.baseUrl}/api/v1/chirps`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer reader-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ text: 'Forbidden reader chirp', author_id: 1 }),
        });
        actualStatus = res.status;
        expectedStatus = 403;
        await res.arrayBuffer();
      } else if (slot < 97) {
        const res = await fetch(`${options.baseUrl}/api/v1/chirps`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer writer-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ text: '   ', author_id: 1 }),
        });
        actualStatus = res.status;
        expectedStatus = 422;
        await res.arrayBuffer();
      } else {
        const res = await fetch(`${options.baseUrl}/api/v1/chirps`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer quota-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ text: 'Over quota chirp', author_id: 1 }),
        });
        actualStatus = res.status;
        expectedStatus = 429;
        await res.arrayBuffer();
      }

      const elapsedMs = performance.now() - t0;
      latenciesAll[i] = elapsedMs;
      byCategory[category].push(elapsedMs);
      statusCounts[actualStatus] = (statusCounts[actualStatus] ?? 0) + 1;
      if (actualStatus !== expectedStatus) {
        unexpectedFailures++;
      }
    }
  });

  await Promise.all(workers);
  const totalMs = performance.now() - tStart;

  return {
    transport: 'http-rest',
    requests: options.requests,
    concurrency: options.concurrency,
    totalMs: Number(totalMs.toFixed(2)),
    rps: Number(((options.requests / totalMs) * 1000).toFixed(2)),
    writeCount,
    unexpectedFailures,
    statusCounts,
    overallLatency: summarizeLatencies(latenciesAll),
    byCategory: {
      feedReads: summarizeLatencies(byCategory.feedReads),
      detailReads: summarizeLatencies(byCategory.detailReads),
      authWrites: summarizeLatencies(byCategory.authWrites),
      guardRejections: summarizeLatencies(byCategory.guardRejections),
    },
  };
}

function readErrorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

async function runInProcessPass(options: {
  readonly client: Awaited<ReturnType<typeof startEnterpriseChirper>>['inProcessClient'];
  readonly requests: number;
  readonly concurrency: number;
  readonly runTag: string;
}) {
  const latenciesAll: number[] = new Array(options.requests);
  const byCategory: Record<CategoryName, number[]> = {
    feedReads: [],
    detailReads: [],
    authWrites: [],
    guardRejections: [],
  };
  const statusCounts: Record<number, number> = {};
  let unexpectedFailures = 0;
  let writeCount = 0;
  let cursor = 0;

  try {
    await options.client.create(
      { text: 'Quota warmup in-process', author_id: 1 },
      { context: { bearerToken: 'quota-token' } },
    );
  } catch {
    // Already exhausted if HTTP pass ran first; ignore.
  }

  const tStart = performance.now();
  const workers = Array.from({ length: Math.min(options.concurrency, options.requests) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= options.requests) break;
      const slot = i % 100;
      const category = classifySlot(slot);
      const t0 = performance.now();
      let actualStatus = 0;
      let expectedStatus = 200;

      if (category === 'feedReads') {
        const page = (i % 4) + 1;
        await options.client.list({ page });
        actualStatus = 200;
        expectedStatus = 200;
      } else if (category === 'detailReads') {
        const id = (i % 200) + 1;
        await options.client.detail({ id });
        actualStatus = 200;
        expectedStatus = 200;
      } else if (category === 'authWrites') {
        const token = WRITER_TOKENS[i % WRITER_TOKENS.length]!;
        const authorId = (i % 10) + 1;
        const mentionTarget = ((i + 1) % 10) + 1;
        await options.client.create(
          {
            text: `Enterprise E4 BFF chirp ${i} @author${mentionTarget}`,
            author_id: authorId,
          },
          {
            context: {
              bearerToken: token,
              idempotencyKey: `${options.runTag}-bff-${i}`,
              traceHeaders: { traceparent: makeTraceparent(i + 1) },
            },
          },
        );
        actualStatus = 201;
        expectedStatus = 201;
        writeCount++;
      } else if (slot < 93) {
        expectedStatus = 401;
        try {
          await options.client.create({ text: 'Unauthenticated chirp', author_id: 1 });
          actualStatus = 200;
        } catch (err) {
          actualStatus = readErrorStatus(err) ?? 500;
        }
      } else if (slot < 95) {
        expectedStatus = 403;
        try {
          await options.client.create(
            { text: 'Forbidden reader chirp', author_id: 1 },
            { context: { bearerToken: 'reader-token' } },
          );
          actualStatus = 200;
        } catch (err) {
          actualStatus = readErrorStatus(err) ?? 500;
        }
      } else if (slot < 97) {
        expectedStatus = 422;
        try {
          await options.client.create(
            { text: '   ', author_id: 1 },
            { context: { bearerToken: 'writer-token' } },
          );
          actualStatus = 200;
        } catch (err) {
          actualStatus = readErrorStatus(err) ?? 500;
        }
      } else {
        expectedStatus = 429;
        try {
          await options.client.create(
            { text: 'Over quota chirp', author_id: 1 },
            { context: { bearerToken: 'quota-token' } },
          );
          actualStatus = 200;
        } catch (err) {
          actualStatus = readErrorStatus(err) ?? 500;
        }
      }

      const elapsedMs = performance.now() - t0;
      latenciesAll[i] = elapsedMs;
      byCategory[category].push(elapsedMs);
      statusCounts[actualStatus] = (statusCounts[actualStatus] ?? 0) + 1;
      if (actualStatus !== expectedStatus) {
        unexpectedFailures++;
      }
    }
  });

  await Promise.all(workers);
  const totalMs = performance.now() - tStart;

  return {
    transport: 'in-process-bff',
    requests: options.requests,
    concurrency: options.concurrency,
    totalMs: Number(totalMs.toFixed(2)),
    rps: Number(((options.requests / totalMs) * 1000).toFixed(2)),
    writeCount,
    unexpectedFailures,
    statusCounts,
    overallLatency: summarizeLatencies(latenciesAll),
    byCategory: {
      feedReads: summarizeLatencies(byCategory.feedReads),
      detailReads: summarizeLatencies(byCategory.detailReads),
      authWrites: summarizeLatencies(byCategory.authWrites),
      guardRejections: summarizeLatencies(byCategory.guardRejections),
    },
  };
}

if (import.meta.main) {
  await configureLogging({ level: 'error', format: 'json' });

  const flags = parseArgs(Deno.args, {
    string: ['transport', 'out'],
  });
  const requests = parseIntFlag(Deno.args, 'requests', 2_000);
  const concurrency = parseIntFlag(Deno.args, 'concurrency', 16);
  const sseSubscribers = parseIntFlag(Deno.args, 'sse-subscribers', 20);
  const transport = flags.transport === 'http' || flags.transport === 'in-process'
    ? flags.transport
    : 'both';

  const instance = await startEnterpriseChirper({
    rateLimit: {
      procedureLimit: 200_000,
      writeLimit: 50_000,
      writeBurst: 50_000,
      writeLimitBySubject: {
        'user:quota-tester': 1,
      },
      windowMs: 3_600_000,
    },
  });

  let sseCollector: SseCollector | null = null;
  try {
    sseCollector = await connectSseSubscribers(instance.baseUrl, sseSubscribers);

    const httpResult = transport === 'in-process' ? null : await runHttpPass({
      baseUrl: instance.baseUrl,
      requests,
      concurrency,
      runTag: 'e4',
    });

    if (httpResult && httpResult.writeCount > 0) {
      await instance.auditWorker.waitForProcessed(httpResult.writeCount, 15_000);
    }

    const inProcessResult = transport === 'http' ? null : await runInProcessPass({
      client: instance.inProcessClient,
      requests,
      concurrency,
      runTag: 'e4',
    });

    const totalWritesExpected = (httpResult?.writeCount ?? 0) + (inProcessResult?.writeCount ?? 0);
    const queueDrainStart = performance.now();
    await instance.auditWorker.waitForProcessed(totalWritesExpected, 15_000);
    const queueDrainWaitMs = Number((performance.now() - queueDrainStart).toFixed(2));

    // Brief settle for SSE readers to consume the final broadcast frame.
    await new Promise((r) => setTimeout(r, 80));
    const sseStats = await sseCollector.stop();
    sseCollector = null;
    const auditStats = await instance.auditWorker.stats();

    if (httpResult) assertEquals(httpResult.unexpectedFailures, 0);
    if (inProcessResult) assertEquals(inProcessResult.unexpectedFailures, 0);

    const inProcessSpeedupOverHttp = httpResult && inProcessResult && httpResult.rps > 0
      ? Number((inProcessResult.rps / httpResult.rps).toFixed(2))
      : null;

    await emitBenchmarkResult({
      benchmark: 'enterprise-workload-e4',
      timestamp: new Date().toISOString(),
      mix: {
        feedReadsPct: 60,
        detailReadsPct: 15,
        authWritesPct: 15,
        guardRejectionsPct: 10,
      },
      config: {
        requestsPerPass: requests,
        concurrency,
        sseSubscribers,
        transport,
      },
      httpRest: httpResult,
      inProcessBff: inProcessResult,
      inProcessSpeedupOverHttp,
      asyncQueue: {
        processedTotal: auditStats.processedTotal,
        retriedTotal: auditStats.retriedTotal,
        deadLetterDepth: auditStats.deadLetterDepth,
        tailDrainWaitMs: queueDrainWaitMs,
      },
      sseFanout: {
        subscribers: sseSubscribers,
        deliveredFrames: sseStats.deliveredFrames,
        deliveryLatency: summarizeLatencies(sseStats.latenciesMs),
      },
    });
  } finally {
    await sseCollector?.stop().catch(() => {});
    await instance.stop();
  }
}
