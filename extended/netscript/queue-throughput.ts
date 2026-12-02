/**
 * Extended NetScript Differentiator Benchmark 3:
 * `@netscript/queue@0.0.10` (`createTypedQueue` + `createParallelQueue` over Deno KV)
 *
 * Measures:
 *   1. Typed Zod-validated sequential enqueue & drain (`createTypedQueue`, c=1)
 *   2. Parallel worker pool drain (`createParallelQueue`, c=8) on CPU-light & I/O-bound (2ms) jobs
 *   3. Zod schema validation guard at enqueue boundary
 *
 * Usage:
 *   deno run -A --unstable-kv --unstable-no-legacy-abort queue-throughput.ts [--jobs 400] [--concurrency 8] [--out results.json]
 *
 * @module
 */

import { assertEquals } from '@std/assert';
import { configureLogging } from '@netscript/logger';
import { createParallelQueue, createTypedQueue, QueueProvider } from '@netscript/queue';
import { z } from 'zod';
import { emitBenchmarkResult, parseIntFlag, summarizeLatencies } from './shared/stats.ts';

const ChirpAuditJobSchema = z.object({
  id: z.number().int().positive(),
  authorId: z.number().int().positive(),
  text: z.string().min(1).max(280),
  enqueuedAtMs: z.number(),
});

type ChirpAuditJob = z.infer<typeof ChirpAuditJobSchema>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function runTypedSequentialBench(jobCount: number, kvPath: string, simulatedIoMs = 0) {
  const queue = createTypedQueue('chirp-audit-seq-' + simulatedIoMs, ChirpAuditJobSchema, {
    provider: QueueProvider.DenoKv,
    autoDiscover: false,
    disableAutoTracing: true,
    connection: { denoKv: { path: kvPath } },
  });

  const allDrained = deferred<void>();
  const e2eLatenciesMs: number[] = [];
  let processed = 0;
  const controller = new AbortController();

  const listenTask = queue.listen(
    async (job) => {
      if (simulatedIoMs > 0) {
        await new Promise((r) => setTimeout(r, simulatedIoMs));
      }
      e2eLatenciesMs.push(performance.now() - job.enqueuedAtMs);
      processed++;
      if (processed >= jobCount) {
        allDrained.resolve();
      }
    },
    { signal: controller.signal },
  );

  try {
    await new Promise((r) => setTimeout(r, 50));

    const enqueueLatenciesMs: number[] = new Array(jobCount);
    const enqueueStart = performance.now();
    for (let i = 0; i < jobCount; i++) {
      const t0 = performance.now();
      await queue.enqueue({
        id: i + 1,
        authorId: (i % 10) + 1,
        text: `Audit chirp ${i + 1} @author${(i % 10) + 1}`,
        enqueuedAtMs: performance.now(),
      });
      enqueueLatenciesMs[i] = performance.now() - t0;
    }
    const enqueueMs = performance.now() - enqueueStart;

    await allDrained.promise;
    const totalDrainMs = performance.now() - enqueueStart;

    return {
      jobs: jobCount,
      simulatedIoMs,
      enqueueMs: Number(enqueueMs.toFixed(2)),
      enqueueThroughputJobsPerSec: Number(((jobCount / enqueueMs) * 1000).toFixed(2)),
      enqueueLatency: summarizeLatencies(enqueueLatenciesMs),
      totalEndToEndMs: Number(totalDrainMs.toFixed(2)),
      drainThroughputJobsPerSec: Number(((jobCount / totalDrainMs) * 1000).toFixed(2)),
      endToEndLatency: summarizeLatencies(e2eLatenciesMs),
    };
  } finally {
    controller.abort();
    await queue.stop();
    await listenTask.catch(() => {});
  }
}

async function runParallelBench(
  jobCount: number,
  concurrency: number,
  kvPath: string,
  simulatedIoMs = 0,
) {
  const queue = createParallelQueue<ChirpAuditJob>('chirp-audit-par-' + simulatedIoMs, {
    provider: QueueProvider.DenoKv,
    autoDiscover: false,
    disableAutoTracing: true,
    concurrency,
    connection: { denoKv: { path: kvPath } },
  });

  const allDrained = deferred<void>();
  const e2eLatenciesMs: number[] = [];
  let processed = 0;
  const controller = new AbortController();

  const listenTask = queue.listen(
    async (job) => {
      const parsed = ChirpAuditJobSchema.parse(job);
      if (simulatedIoMs > 0) {
        await new Promise((r) => setTimeout(r, simulatedIoMs));
      }
      e2eLatenciesMs.push(performance.now() - parsed.enqueuedAtMs);
      processed++;
      if (processed >= jobCount) {
        allDrained.resolve();
      }
    },
    { signal: controller.signal },
  );

  try {
    await new Promise((r) => setTimeout(r, 50));

    const enqueueStart = performance.now();
    const enqueueBatchSize = 25;
    for (let offset = 0; offset < jobCount; offset += enqueueBatchSize) {
      const batchEnd = Math.min(jobCount, offset + enqueueBatchSize);
      const promises: Promise<void>[] = [];
      for (let i = offset; i < batchEnd; i++) {
        promises.push(
          queue.enqueue({
            id: i + 1,
            authorId: (i % 10) + 1,
            text: `Parallel audit chirp ${i + 1}`,
            enqueuedAtMs: performance.now(),
          }),
        );
      }
      await Promise.all(promises);
    }
    const enqueueMs = performance.now() - enqueueStart;

    await allDrained.promise;
    const totalDrainMs = performance.now() - enqueueStart;

    return {
      jobs: jobCount,
      concurrency,
      simulatedIoMs,
      enqueueMs: Number(enqueueMs.toFixed(2)),
      enqueueThroughputJobsPerSec: Number(((jobCount / enqueueMs) * 1000).toFixed(2)),
      totalEndToEndMs: Number(totalDrainMs.toFixed(2)),
      drainThroughputJobsPerSec: Number(((jobCount / totalDrainMs) * 1000).toFixed(2)),
      endToEndLatency: summarizeLatencies(e2eLatenciesMs),
    };
  } finally {
    controller.abort();
    await queue.stop();
    await listenTask.catch(() => {});
  }
}

if (import.meta.main) {
  await configureLogging({ level: 'warning', format: 'json' });

  const jobs = parseIntFlag(Deno.args, 'jobs', 400);
  const ioJobs = Math.min(jobs, 200);
  const concurrency = parseIntFlag(Deno.args, 'concurrency', 8);

  const kvSeqPath = await Deno.makeTempFile({ prefix: 'ns-queue-seq-', suffix: '.sqlite' });
  const kvParPath = await Deno.makeTempFile({ prefix: 'ns-queue-par-', suffix: '.sqlite' });
  const kvIoSeqPath = await Deno.makeTempFile({ prefix: 'ns-queue-io-seq-', suffix: '.sqlite' });
  const kvIoParPath = await Deno.makeTempFile({ prefix: 'ns-queue-io-par-', suffix: '.sqlite' });

  try {
    const validationProbe = createTypedQueue('chirp-validation-probe', ChirpAuditJobSchema, {
      provider: QueueProvider.DenoKv,
      autoDiscover: false,
      disableAutoTracing: true,
      connection: { denoKv: { path: kvSeqPath } },
    });
    let rejectedInvalidPayload = false;
    try {
      await validationProbe.enqueue({
        id: -1,
        authorId: 1,
        text: '',
        enqueuedAtMs: 0,
      });
    } catch {
      rejectedInvalidPayload = true;
    } finally {
      await validationProbe.stop();
    }
    assertEquals(rejectedInvalidPayload, true);

    const typedSequential = await runTypedSequentialBench(jobs, kvSeqPath, 0);
    const parallel = await runParallelBench(jobs, concurrency, kvParPath, 0);

    const ioSequential = await runTypedSequentialBench(ioJobs, kvIoSeqPath, 4);
    const ioParallel = await runParallelBench(ioJobs, concurrency, kvIoParPath, 4);

    await emitBenchmarkResult({
      benchmark: 'queue-throughput',
      timestamp: new Date().toISOString(),
      backend: 'DenoKv',
      validationGuardVerified: rejectedInvalidPayload,
      zeroIoHandler: {
        typedSequential,
        parallel,
        parallelDrainSpeedup: Number(
          (parallel.drainThroughputJobsPerSec / typedSequential.drainThroughputJobsPerSec).toFixed(2),
        ),
      },
      ioBound4msHandler: {
        typedSequential: ioSequential,
        parallel: ioParallel,
        parallelDrainSpeedup: Number(
          (ioParallel.drainThroughputJobsPerSec / ioSequential.drainThroughputJobsPerSec).toFixed(2),
        ),
      },
    });
  } finally {
    await Promise.all([
      Deno.remove(kvSeqPath).catch(() => {}),
      Deno.remove(kvParPath).catch(() => {}),
      Deno.remove(kvIoSeqPath).catch(() => {}),
      Deno.remove(kvIoParPath).catch(() => {}),
    ]);
  }
}
