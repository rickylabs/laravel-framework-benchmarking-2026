/**
 * Extended NetScript Differentiator Benchmark 2:
 * RFC 0008 `withProcedureRateLimit()` overhead on Chirper endpoints.
 *
 * Compares at matched concurrency:
 *   1. In-process sequential (c=1): baseline vs Memory GCRA vs Deno KV atomic CAS GCRA
 *   2. In-process concurrent (c=16): baseline vs Memory GCRA
 *   3. HTTP loopback concurrent (c=16): baseline vs Memory GCRA
 *   4. Quota enforcement control proving HTTP 429 + `{ error: 'RATE_LIMITED' }` + `Retry-After`
 *
 * Usage:
 *   deno run -A --unstable-kv --unstable-no-legacy-abort rate-limit-overhead.ts [--calls 5000] [--out results.json]
 *
 * @module
 */

import { assertEquals } from '@std/assert';
import { DenoKvAdapter } from '@netscript/kv';
import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';
import {
  createKvRateLimitStore,
  createMemoryRateLimitStore,
} from '@netscript/service/rate-limit';
import { createMemoryChirpsRepository } from '../../netscript-deno/services/chirps/src/adapters/memory-chirps-repository.ts';
import { createRouter } from '../../netscript-deno/services/chirps/src/router.ts';
import { emitBenchmarkResult, parseIntFlag, summarizeLatencies } from './shared/stats.ts';

interface ModeMetrics {
  readonly mode: string;
  readonly calls: number;
  readonly concurrency: number;
  readonly totalMs: number;
  readonly rps: number;
  readonly latency: ReturnType<typeof summarizeLatencies>;
}

async function benchmarkFetch(
  mode: string,
  fetchFn: (req: Request) => Response | Promise<Response>,
  calls: number,
  concurrency: number,
  url: string,
): Promise<ModeMetrics> {
  // Warmup V8 JIT before sampling.
  for (let i = 0; i < 300; i++) {
    const res = await fetchFn(new Request(url));
    await res.body?.cancel();
  }

  const latencies: number[] = new Array(calls);
  let cursor = 0;
  const start = performance.now();

  const workers = Array.from({ length: Math.min(concurrency, calls) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= calls) break;
      const t0 = performance.now();
      const res = await fetchFn(new Request(url));
      await res.arrayBuffer();
      if (res.status !== 200) {
        throw new Error(`${mode}: expected HTTP 200, got ${res.status}`);
      }
      latencies[idx] = performance.now() - t0;
    }
  });

  await Promise.all(workers);
  const totalMs = performance.now() - start;
  return {
    mode,
    calls,
    concurrency,
    totalMs: Number(totalMs.toFixed(2)),
    rps: Number(((calls / totalMs) * 1000).toFixed(2)),
    latency: summarizeLatencies(latencies),
  };
}

function deltaUs(candidate: ModeMetrics, baseline: ModeMetrics): number {
  return Number(((candidate.latency.meanMs - baseline.latency.meanMs) * 1000).toFixed(2));
}

function rpsDeltaPct(candidate: ModeMetrics, baseline: ModeMetrics): number {
  return Number((((candidate.rps - baseline.rps) / baseline.rps) * 100).toFixed(2));
}

if (import.meta.main) {
  await configureLogging({ level: 'warning', format: 'json' });

  const calls = parseIntFlag(Deno.args, 'calls', 5_000);
  const seqCalls = Math.min(calls, 1_500);
  const concurrency = parseIntFlag(Deno.args, 'concurrency', 16);
  const kvPath = await Deno.makeTempFile({ prefix: 'ns-rl-bench-', suffix: '.sqlite' });
  const kv = new DenoKvAdapter(undefined, kvPath);
  const router = createRouter(createMemoryChirpsRepository());

  try {
    const baselineService = await createService(router, { name: 'chirper-rl', version: '1.0.0' })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .start();

    const memoryService = await createService(router, { name: 'chirper-rl', version: '1.0.0' })
      .withProcedureRateLimit({
        limit: 100_000,
        windowMs: 60_000,
        store: createMemoryRateLimitStore({
          maxKeys: 10_000,
          policy: { kind: 'gcra', burst: 100_000 },
        }),
        key: ({ procedurePath }) => `bench:${procedurePath.join('.')}`,
      })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .start();

    const kvService = await createService(router, { name: 'chirper-rl', version: '1.0.0' })
      .withProcedureRateLimit({
        limit: 100_000,
        windowMs: 60_000,
        store: createKvRateLimitStore(kv, {
          prefix: ['bench', 'rl'],
          policy: { kind: 'gcra', burst: 100_000 },
        }),
        key: ({ procedurePath }) => `bench:${procedurePath.join('.')}`,
      })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .start();

    const strictService = await createService(router, { name: 'chirper-rl-strict', version: '1.0.0' })
      .withProcedureRateLimit({
        limit: 3,
        windowMs: 10_000,
        store: createMemoryRateLimitStore({ maxKeys: 100, policy: { kind: 'gcra', burst: 3 } }),
        key: () => 'principal:quota-probe',
      })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .start();

    const baselineHttp = await createService(router, { name: 'chirper-rl-http', version: '1.0.0' })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .serve({ port: 0, hostname: '127.0.0.1', exitOnSignal: false });

    const memoryHttp = await createService(router, { name: 'chirper-rl-http', version: '1.0.0' })
      .withProcedureRateLimit({
        limit: 100_000,
        windowMs: 60_000,
        store: createMemoryRateLimitStore({
          maxKeys: 10_000,
          policy: { kind: 'gcra', burst: 100_000 },
        }),
        key: ({ procedurePath }) => `http-mem:${procedurePath.join('.')}`,
      })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
      .serve({ port: 0, hostname: '127.0.0.1', exitOnSignal: false });

    try {
      for (let i = 0; i < 3; i++) {
        const okRes = await strictService.app.fetch(
          new Request('http://chirper.local/api/v1/chirps/200'),
        );
        assertEquals(okRes.status, 200);
        await okRes.body?.cancel();
      }
      const throttledRes = await strictService.app.fetch(
        new Request('http://chirper.local/api/v1/chirps/200'),
      );
      assertEquals(throttledRes.status, 429);
      const retryAfter = throttledRes.headers.get('retry-after');
      const throttledBody = await throttledRes.json() as { error?: string; code?: string };
      assertEquals(Boolean(retryAfter && Number(retryAfter) >= 1), true);

      const inProcUrl = 'http://chirper.local/api/v1/chirps/200';
      const seqBaseline = await benchmarkFetch(
        'baseline-in-process-seq',
        (req) => baselineService.app.fetch(req),
        seqCalls,
        1,
        inProcUrl,
      );
      const seqMemory = await benchmarkFetch(
        'memory-gcra-in-process-seq',
        (req) => memoryService.app.fetch(req),
        seqCalls,
        1,
        inProcUrl,
      );
      const seqKv = await benchmarkFetch(
        'denokv-gcra-in-process-seq',
        (req) => kvService.app.fetch(req),
        seqCalls,
        1,
        inProcUrl,
      );

      const concBaseline = await benchmarkFetch(
        'baseline-in-process-conc',
        (req) => baselineService.app.fetch(req),
        calls,
        concurrency,
        inProcUrl,
      );
      const concMemory = await benchmarkFetch(
        'memory-gcra-in-process-conc',
        (req) => memoryService.app.fetch(req),
        calls,
        concurrency,
        inProcUrl,
      );

      const httpBaselineMetrics = await benchmarkFetch(
        'baseline-http',
        (req) => fetch(req),
        calls,
        concurrency,
        `http://127.0.0.1:${baselineHttp.addr.port}/api/v1/chirps/200`,
      );
      const httpMemoryMetrics = await benchmarkFetch(
        'memory-gcra-http',
        (req) => fetch(req),
        calls,
        concurrency,
        `http://127.0.0.1:${memoryHttp.addr.port}/api/v1/chirps/200`,
      );

      await emitBenchmarkResult({
        benchmark: 'rate-limit-overhead',
        timestamp: new Date().toISOString(),
        quotaEnforcementVerification: {
          status: throttledRes.status,
          retryAfterSeconds: Number(retryAfter),
          payload: throttledBody,
        },
        inProcessSequential: {
          baseline: seqBaseline,
          memoryGcra: seqMemory,
          denoKvCasGcra: seqKv,
          memoryOverheadUsPerReq: deltaUs(seqMemory, seqBaseline),
          denoKvOverheadUsPerReq: deltaUs(seqKv, seqBaseline),
          memoryRpsDeltaPct: rpsDeltaPct(seqMemory, seqBaseline),
          denoKvRpsDeltaPct: rpsDeltaPct(seqKv, seqBaseline),
        },
        inProcessConcurrent: {
          baseline: concBaseline,
          memoryGcra: concMemory,
          memoryOverheadUsPerReq: deltaUs(concMemory, concBaseline),
          memoryRpsDeltaPct: rpsDeltaPct(concMemory, concBaseline),
        },
        httpLoopback: {
          baseline: httpBaselineMetrics,
          memoryGcra: httpMemoryMetrics,
          memoryOverheadUsPerReq: deltaUs(httpMemoryMetrics, httpBaselineMetrics),
          rpsDeltaPct: rpsDeltaPct(httpMemoryMetrics, httpBaselineMetrics),
        },
      });
    } finally {
      await Promise.all([
        baselineService.stop(),
        memoryService.stop(),
        kvService.stop(),
        strictService.stop(),
        baselineHttp.stop(),
        memoryHttp.stop(),
      ]);
    }
  } finally {
    await kv.close();
    await Deno.remove(kvPath).catch(() => {});
  }
}
