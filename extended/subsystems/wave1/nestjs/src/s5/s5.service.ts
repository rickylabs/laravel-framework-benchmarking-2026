import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { runCpuKernel } from "./cpu-kernel";

interface PendingTask {
  resolve: (value: { digest?: number; durationMs: number }) => void;
  reject: (err: unknown) => void;
}

interface CpuQueuedItem {
  iterations: number;
  resolve: (value: { digest: number; durationMs: number }) => void;
  reject: (err: unknown) => void;
}

interface PoolSlot {
  worker: Worker;
  busyCpu: boolean;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

@Injectable()
export class S5Service implements OnModuleInit, OnModuleDestroy {
  readonly workerMode = process.env.WORKER_MODE || "in-process";
  private readonly poolSize = parsePositiveInt(process.env.WORKER_POOL_SIZE, 4);

  private cpuCompleted = 0;
  private ioCompleted = 0;
  private activeWorkers = 0;

  private slots: PoolSlot[] = [];
  private nextReqId = 1;
  private nextIoIdx = 0;
  private readonly pending = new Map<number, PendingTask>();
  private readonly cpuQueue: CpuQueuedItem[] = [];

  onModuleInit(): void {
    if (this.workerMode === "in-process") {
      return;
    }

    const workerPath = path.join(__dirname, "cpu-worker.js");
    for (let i = 0; i < this.poolSize; i++) {
      const worker = new Worker(workerPath);
      const slot: PoolSlot = { worker, busyCpu: false };

      worker.on(
        "message",
        (msg: { id: number; digest?: number; durationMs: number }) => {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter.resolve({ digest: msg.digest, durationMs: msg.durationMs });
          }
          if (msg.digest !== undefined) {
            slot.busyCpu = false;
            this.drainCpuQueue(slot);
          }
        },
      );

      worker.on("error", (err) => {
        slot.busyCpu = false;
        for (const [id, p] of this.pending.entries()) {
          p.reject(err);
          this.pending.delete(id);
        }
      });

      this.slots.push(slot);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled(this.slots.map((s) => s.worker.terminate()));
    this.slots = [];
  }

  private drainCpuQueue(slot: PoolSlot): void {
    const next = this.cpuQueue.shift();
    if (!next) return;
    slot.busyCpu = true;
    const id = this.nextReqId++;
    this.pending.set(id, {
      resolve: (res) =>
        next.resolve({ digest: res.digest ?? 0, durationMs: res.durationMs }),
      reject: next.reject,
    });
    slot.worker.postMessage({ id, type: "cpu", iterations: next.iterations });
  }

  private runCpuInPool(
    iterations: number,
  ): Promise<{ digest: number; durationMs: number }> {
    return new Promise((resolve, reject) => {
      const freeSlot = this.slots.find((s) => !s.busyCpu);
      if (!freeSlot) {
        this.cpuQueue.push({ iterations, resolve, reject });
        return;
      }
      freeSlot.busyCpu = true;
      const id = this.nextReqId++;
      this.pending.set(id, {
        resolve: (res) =>
          resolve({ digest: res.digest ?? 0, durationMs: res.durationMs }),
        reject,
      });
      freeSlot.worker.postMessage({ id, type: "cpu", iterations });
    });
  }

  private runIoInPool(delayMs: number): Promise<{ durationMs: number }> {
    return new Promise((resolve, reject) => {
      if (this.slots.length === 0) {
        const t0 = performance.now();
        setTimeout(() => {
          resolve({ durationMs: Number((performance.now() - t0).toFixed(2)) });
        }, delayMs);
        return;
      }
      const slot = this.slots[this.nextIoIdx++ % this.slots.length];
      const id = this.nextReqId++;
      this.pending.set(id, {
        resolve: (res) => resolve({ durationMs: res.durationMs }),
        reject,
      });
      slot.worker.postMessage({ id, type: "io", delayMs });
    });
  }

  async runCpu(iterationsRaw: unknown): Promise<{
    ok: true;
    mode: string;
    iterations: number;
    digest: number;
    durationMs: number;
  }> {
    const n = Number(iterationsRaw ?? 2_000_000);
    const iterations = Number.isSafeInteger(n) && n >= 0 ? n : 2_000_000;

    this.activeWorkers++;
    try {
      if (this.workerMode === "in-process") {
        const t0 = performance.now();
        const digest = runCpuKernel(iterations);
        const durationMs = Number((performance.now() - t0).toFixed(2));
        this.cpuCompleted++;
        return {
          ok: true,
          mode: this.workerMode,
          iterations,
          digest,
          durationMs,
        };
      }

      const { digest, durationMs } = await this.runCpuInPool(iterations);
      this.cpuCompleted++;
      return {
        ok: true,
        mode: this.workerMode,
        iterations,
        digest,
        durationMs,
      };
    } finally {
      this.activeWorkers--;
    }
  }

  async runIo(delayRaw: unknown): Promise<{
    ok: true;
    delayMs: number;
    durationMs: number;
  }> {
    const d = Number(delayRaw ?? 10);
    const delayMs = Number.isFinite(d) && d >= 0 ? d : 10;

    this.activeWorkers++;
    try {
      if (this.workerMode === "in-process") {
        const t0 = performance.now();
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        const durationMs = Number((performance.now() - t0).toFixed(2));
        this.ioCompleted++;
        return { ok: true, delayMs, durationMs };
      }

      const { durationMs } = await this.runIoInPool(delayMs);
      this.ioCompleted++;
      return { ok: true, delayMs, durationMs };
    } finally {
      this.activeWorkers--;
    }
  }

  getStats(): {
    cpuCompleted: number;
    ioCompleted: number;
    activeWorkers: number;
    workerMode: string;
  } {
    return {
      cpuCompleted: this.cpuCompleted,
      ioCompleted: this.ioCompleted,
      activeWorkers: this.activeWorkers,
      workerMode: this.workerMode,
    };
  }
}
