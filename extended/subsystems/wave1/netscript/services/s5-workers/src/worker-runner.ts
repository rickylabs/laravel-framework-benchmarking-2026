/**
 * Phase F Wave F1 Track S5 (`@netscript/plugin-workers-core`): Background & Compute Workers.
 *
 * Compares:
 *   - `WORKER_MODE=in-process`: `InProcessJobRunner` executing on the HTTP event loop
 *   - `WORKER_MODE=worker-pool | native-pool`: `InProcessJobRunner` dispatching CPU
 *     kernels across a bounded pool of `WORKER_POOL_SIZE` Deno Web Worker isolates.
 */

import { createSuccessResult, defineJob } from '@netscript/plugin-workers-core';
import {
  InProcessJobRunner,
  type JobDefinition as RuntimeJobDefinition,
} from '@netscript/plugin-workers-core/runtime';
import { z } from 'zod';
import { CPU_WORKER_DATA_URL, DEFAULT_CPU_ITERATIONS, runCpuKernel } from './cpu-kernel.ts';

export const CpuPayloadSchema = z.object({
  iterations: z.number().int().min(1).max(200_000_000).default(DEFAULT_CPU_ITERATIONS),
});

export const IoPayloadSchema = z.object({
  delayMs: z.number().min(0).max(60_000).default(10),
});

interface CpuOutput {
  readonly digest: number;
  readonly durationMs: number;
}

interface IoOutput {
  readonly delayMs: number;
  readonly durationMs: number;
}

class CpuWorkerPool {
  readonly #workers: Worker[] = [];
  readonly #idle: number[] = [];
  readonly #waiters: Array<(workerIdx: number) => void> = [];
  readonly #inFlight = new Map<
    number,
    {
      readonly workerIdx: number;
      readonly resolve: (res: CpuOutput) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  #nextId = 1;
  #closed = false;

  constructor(size: number) {
    for (let idx = 0; idx < size; idx++) {
      const worker = new Worker(CPU_WORKER_DATA_URL, { type: 'module' });
      worker.onmessage = (ev: MessageEvent<{ id: number; digest: number; durationMs: number }>) => {
        const msg = ev.data;
        const pending = this.#inFlight.get(msg.id);
        if (pending) {
          this.#inFlight.delete(msg.id);
          this.#release(pending.workerIdx);
          pending.resolve({ digest: msg.digest >>> 0, durationMs: msg.durationMs });
        }
      };
      worker.onerror = (ev) => {
        for (const [id, pending] of this.#inFlight.entries()) {
          if (pending.workerIdx === idx) {
            this.#inFlight.delete(id);
            pending.reject(new Error(ev.message || 'Worker error'));
          }
        }
        this.#release(idx);
      };
      this.#workers.push(worker);
      this.#idle.push(idx);
    }
  }

  get size(): number {
    return this.#workers.length;
  }

  #acquire(): Promise<number> {
    if (this.#closed) return Promise.reject(new Error('Worker pool closed'));
    const freeIdx = this.#idle.shift();
    if (freeIdx !== undefined) return Promise.resolve(freeIdx);
    return new Promise<number>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  #release(workerIdx: number): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter(workerIdx);
    else this.#idle.push(workerIdx);
  }

  async run(iterations: number): Promise<CpuOutput> {
    const workerIdx = await this.#acquire();
    const id = this.#nextId++;
    return await new Promise<CpuOutput>((resolve, reject) => {
      this.#inFlight.set(id, { workerIdx, resolve, reject });
      this.#workers[workerIdx]!.postMessage({ id, iterations });
    });
  }

  close(): void {
    this.#closed = true;
    for (const worker of this.#workers) worker.terminate();
    this.#workers.length = 0;
    this.#idle.length = 0;
  }
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function startS5Runtime() {
  const rawMode = (Deno.env.get('WORKER_MODE') ?? 'in-process').trim().toLowerCase();
  const workerMode = rawMode === 'worker-pool' || rawMode === 'native-pool'
    ? rawMode
    : 'in-process';
  const usePool = workerMode !== 'in-process';
  const poolSize = usePool ? parsePositiveInt(Deno.env.get('WORKER_POOL_SIZE'), 4) : 0;

  const pool = usePool ? new CpuWorkerPool(poolSize) : null;
  const runner = new InProcessJobRunner({ id: `wave1-s5-${workerMode}` });

  const cpuJob = defineJob('wave1.cpu')
    .payload(CpuPayloadSchema)
    .handler(async ({ payload }) => {
      if (pool) {
        const res = await pool.run(payload.iterations);
        return createSuccessResult(res);
      }
      const t0 = performance.now();
      const digest = runCpuKernel(payload.iterations);
      const durationMs = performance.now() - t0;
      return createSuccessResult({ digest, durationMs } satisfies CpuOutput);
    })
    .build() as unknown as RuntimeJobDefinition<
      string,
      z.infer<typeof CpuPayloadSchema>,
      CpuOutput
    >;

  const ioJob = defineJob('wave1.io')
    .payload(IoPayloadSchema)
    .handler(async ({ payload }) => {
      const t0 = performance.now();
      if (payload.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, payload.delayMs));
      }
      const durationMs = performance.now() - t0;
      return createSuccessResult({ delayMs: payload.delayMs, durationMs } satisfies IoOutput);
    })
    .build() as unknown as RuntimeJobDefinition<
      string,
      z.infer<typeof IoPayloadSchema>,
      IoOutput
    >;

  let cpuCompleted = 0;
  let ioCompleted = 0;

  return {
    workerMode,

    async runCpu(input: z.infer<typeof CpuPayloadSchema>) {
      const result = await runner.dispatch(cpuJob, {
        id: crypto.randomUUID(),
        job: cpuJob,
        payload: input,
      });
      if (!result.success || !result.data) {
        throw new Error(result.success ? 'No output' : result.error);
      }
      cpuCompleted++;
      return {
        ok: true,
        mode: workerMode,
        iterations: input.iterations,
        digest: result.data.digest,
        durationMs: Number(result.data.durationMs.toFixed(3)),
      };
    },

    async runIo(input: z.infer<typeof IoPayloadSchema>) {
      const result = await runner.dispatch(ioJob, {
        id: crypto.randomUUID(),
        job: ioJob,
        payload: input,
      });
      if (!result.success || !result.data) {
        throw new Error(result.success ? 'No output' : result.error);
      }
      ioCompleted++;
      return {
        ok: true,
        delayMs: result.data.delayMs,
        durationMs: Number(result.data.durationMs.toFixed(3)),
      };
    },

    stats() {
      return {
        cpuCompleted,
        ioCompleted,
        activeWorkers: pool?.size ?? 0,
        workerMode,
      };
    },

    async close() {
      await runner.stop();
      pool?.close();
    },
  };
}
