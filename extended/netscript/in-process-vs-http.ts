/**
 * Extended NetScript Differentiator Benchmark 1:
 * RFC 0011 `@netscript/sdk/in-process` vs HTTP `@netscript/sdk/client`
 *
 * Calls the exact same Chirper ServiceBuilder router via:
 *   1. `ServiceBuilder.start()` + `createInProcessServiceClient()` (zero-TCP Request/Response)
 *   2. `ServiceBuilder.serve()` + HTTP `createServiceClient()` (loopback HTTP/1.1 keepalive)
 *
 * Default: 10,000 sequential detail calls + 10,000 concurrent detail calls + 2,000 feed list calls.
 *
 * Usage:
 *   deno run -A --unstable-kv --unstable-no-legacy-abort in-process-vs-http.ts [--calls 10000] [--out results.json]
 *
 * @module
 */

import { assertEquals } from '@std/assert';
import { configureLogging } from '@netscript/logger';
import { createServiceClient } from '@netscript/sdk/client';
import { createInProcessServiceClient } from '@netscript/sdk/in-process';
import { createService } from '@netscript/service';
import { ChirpsContractV1 } from '../../netscript-deno/contracts/mod.ts';
import { createMemoryChirpsRepository } from '../../netscript-deno/services/chirps/src/adapters/memory-chirps-repository.ts';
import { createRouter } from '../../netscript-deno/services/chirps/src/router.ts';
import { emitBenchmarkResult, parseIntFlag, summarizeLatencies } from './shared/stats.ts';

interface PhaseResult {
  readonly calls: number;
  readonly concurrency: number;
  readonly totalMs: number;
  readonly rps: number;
  readonly latency: ReturnType<typeof summarizeLatencies>;
}

async function runBatch(
  calls: number,
  concurrency: number,
  fn: (index: number) => Promise<void>,
): Promise<PhaseResult> {
  const latencies: number[] = new Array(calls);
  let cursor = 0;
  const start = performance.now();

  const workers = Array.from({ length: Math.min(concurrency, calls) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= calls) break;
      const t0 = performance.now();
      await fn(idx);
      latencies[idx] = performance.now() - t0;
    }
  });

  await Promise.all(workers);
  const totalMs = performance.now() - start;
  return {
    calls,
    concurrency,
    totalMs: Number(totalMs.toFixed(2)),
    rps: Number(((calls / totalMs) * 1000).toFixed(2)),
    latency: summarizeLatencies(latencies),
  };
}

if (import.meta.main) {
  await configureLogging({ level: 'warning', format: 'json' });

  const detailCalls = parseIntFlag(Deno.args, 'calls', 10_000);
  const listCalls = parseIntFlag(Deno.args, 'list-calls', 2_000);
  const concurrency = parseIntFlag(Deno.args, 'concurrency', 32);

  const router = createRouter(createMemoryChirpsRepository());

  const started = await createService(router, { name: 'chirper', version: '1.0.0' })
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
    .start();

  const running = await createService(router, { name: 'chirper', version: '1.0.0' })
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
    .serve({ port: 0, hostname: '127.0.0.1', exitOnSignal: false });

  try {
    const inProcessClient = createInProcessServiceClient({
      contract: ChirpsContractV1,
      serviceName: 'chirper',
      routerName: 'chirps',
      app: started.app,
    });

    const httpClient = createServiceClient({
      contract: ChirpsContractV1,
      serviceName: 'chirper',
      routerName: 'chirps',
      resolveServiceUrl: () => `http://127.0.0.1:${running.addr.port}`,
    });

    // Warmup & correctness verification on both transports.
    for (let i = 0; i < 200; i++) {
      const id = (i % 200) + 1;
      const [inProcChirp, httpChirp] = await Promise.all([
        inProcessClient.detail({ id }),
        httpClient.detail({ id }),
      ]);
      assertEquals(inProcChirp.id, id);
      assertEquals(httpChirp.id, id);
    }

    const inProcessSeqDetail = await runBatch(detailCalls, 1, async (i) => {
      const res = await inProcessClient.detail({ id: (i % 200) + 1 });
      if (res.id <= 0) throw new Error('Invalid chirp');
    });

    const httpSeqDetail = await runBatch(detailCalls, 1, async (i) => {
      const res = await httpClient.detail({ id: (i % 200) + 1 });
      if (res.id <= 0) throw new Error('Invalid chirp');
    });

    const inProcessConcDetail = await runBatch(detailCalls, concurrency, async (i) => {
      const res = await inProcessClient.detail({ id: (i % 200) + 1 });
      if (res.id <= 0) throw new Error('Invalid chirp');
    });

    const httpConcDetail = await runBatch(detailCalls, concurrency, async (i) => {
      const res = await httpClient.detail({ id: (i % 200) + 1 });
      if (res.id <= 0) throw new Error('Invalid chirp');
    });

    const inProcessConcList = await runBatch(listCalls, concurrency, async (i) => {
      const res = await inProcessClient.list({ page: (i % 4) + 1 });
      if (res.results.length !== 50) throw new Error('Invalid page');
    });

    const httpConcList = await runBatch(listCalls, concurrency, async (i) => {
      const res = await httpClient.list({ page: (i % 4) + 1 });
      if (res.results.length !== 50) throw new Error('Invalid page');
    });

    await emitBenchmarkResult({
      benchmark: 'in-process-vs-http',
      timestamp: new Date().toISOString(),
      config: { detailCalls, listCalls, concurrency },
      detailSequential: {
        inProcess: inProcessSeqDetail,
        http: httpSeqDetail,
        speedupRps: Number((inProcessSeqDetail.rps / httpSeqDetail.rps).toFixed(2)),
        p50Speedup: Number(
          (httpSeqDetail.latency.p50Ms / Math.max(inProcessSeqDetail.latency.p50Ms, 0.0001)).toFixed(2),
        ),
      },
      detailConcurrent: {
        inProcess: inProcessConcDetail,
        http: httpConcDetail,
        speedupRps: Number((inProcessConcDetail.rps / httpConcDetail.rps).toFixed(2)),
        p50Speedup: Number(
          (httpConcDetail.latency.p50Ms / Math.max(inProcessConcDetail.latency.p50Ms, 0.0001)).toFixed(2),
        ),
      },
      listConcurrent50Items: {
        inProcess: inProcessConcList,
        http: httpConcList,
        speedupRps: Number((inProcessConcList.rps / httpConcList.rps).toFixed(2)),
      },
    });
  } finally {
    await Promise.all([started.stop(), running.stop()]);
  }
}
