import type { openNativeLib } from './ffi-wrapper.ts';

export interface CpuRunner {
  readonly mode: string;
  readonly activeWorkers: number;
  runCpu(iterations: number): Promise<number>;
  close(): void;
}

export function runCpuKernelJs(iterations: number): number {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < iterations; i++) {
    h ^= i >>> 0;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= h >>> 13;
  }
  return h >>> 0;
}

const PURE_TS_WORKER_URL = `data:application/javascript;charset=utf-8,${
  encodeURIComponent(`
const runCpuKernelJs = ${runCpuKernelJs.toString()};
self.onmessage = (ev) => {
  const { id, iterations } = ev.data;
  const digest = runCpuKernelJs(iterations);
  self.postMessage({ id, digest });
};
`)
}`;

const WASM_WORKER_URL = `data:application/javascript;charset=utf-8,${
  encodeURIComponent(`
let fnv1a = null;
self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    const inst = await WebAssembly.instantiate(msg.module);
    fnv1a = inst.exports.fnv1a_kernel;
    self.postMessage({ type: 'ready' });
    return;
  }
  const digest = fnv1a(BigInt(msg.iterations)) >>> 0;
  self.postMessage({ type: 'res', id: msg.id, digest });
};
`)
}`;

class WebWorkerCpuPool implements CpuRunner {
  readonly mode: string;
  readonly #workers: Worker[] = [];
  readonly #idle: number[] = [];
  readonly #waiters: Array<(idx: number) => void> = [];
  readonly #inFlight = new Map<
    number,
    { workerIdx: number; resolve: (d: number) => void; reject: (e: Error) => void }
  >();
  #nextId = 1;

  constructor(
    mode: string,
    size: number,
    workerUrl: string,
    initPayload?: (w: Worker) => Promise<void>,
  ) {
    this.mode = mode;
    for (let i = 0; i < size; i++) {
      const w = new Worker(workerUrl, { type: 'module' });
      w.onmessage = (ev: MessageEvent<{ type?: string; id?: number; digest?: number }>) => {
        if (ev.data.type === 'ready') return;
        const id = ev.data.id!;
        const p = this.#inFlight.get(id);
        if (p) {
          this.#inFlight.delete(id);
          this.#release(p.workerIdx);
          p.resolve((ev.data.digest ?? 0) >>> 0);
        }
      };
      w.onerror = (ev) => {
        for (const [id, p] of this.#inFlight.entries()) {
          if (p.workerIdx === i) {
            this.#inFlight.delete(id);
            p.reject(new Error(ev.message || 'Worker error'));
          }
        }
        this.#release(i);
      };
      this.#workers.push(w);
      if (initPayload) {
        initPayload(w).then(() => this.#release(i)).catch((err) => {
          console.error('Worker init failed:', err);
        });
      } else {
        this.#idle.push(i);
      }
    }
  }

  get activeWorkers(): number {
    return this.#workers.length - this.#idle.length;
  }

  #acquire(): Promise<number> {
    const free = this.#idle.pop();
    if (free !== undefined) return Promise.resolve(free);
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  #release(idx: number): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(idx);
    else this.#idle.push(idx);
  }

  async runCpu(iterations: number): Promise<number> {
    const workerIdx = await this.#acquire();
    const id = this.#nextId++;
    return await new Promise<number>((resolve, reject) => {
      this.#inFlight.set(id, { workerIdx, resolve, reject });
      this.#workers[workerIdx].postMessage({ id, iterations });
    });
  }

  close(): void {
    for (const w of this.#workers) w.terminate();
  }
}

export async function createCpuRunner(
  impl: string,
  poolSize: number,
  native: ReturnType<typeof openNativeLib> | null,
  wasmPath: string,
): Promise<CpuRunner> {
  if (impl === 'pure-ts-pool') {
    return new WebWorkerCpuPool('pure-ts-pool', poolSize, PURE_TS_WORKER_URL);
  }
  if (impl === 'rust-wasm-pool') {
    const wasmBytes = await Deno.readFile(wasmPath);
    const mod = await WebAssembly.compile(wasmBytes);
    const pool = new WebWorkerCpuPool('rust-wasm-pool', poolSize, WASM_WORKER_URL, (w) => {
      return new Promise<void>((resolve) => {
        const orig = w.onmessage;
        w.onmessage = (ev: MessageEvent<{ type?: string }>) => {
          if (ev.data?.type === 'ready') {
            w.onmessage = orig;
            resolve();
          }
        };
        w.postMessage({ type: 'init', module: mod });
      });
    });
    // Warm up one acquire/release so workers finish compiling before /up
    return pool;
  }
  if (impl === 'rust-ffi-nonblocking') {
    if (!native) throw new Error('Native library required for rust-ffi-nonblocking');
    let active = 0;
    return {
      mode: 'rust-ffi-nonblocking',
      get activeWorkers() {
        return active;
      },
      async runCpu(iterations: number): Promise<number> {
        active++;
        try {
          return (await native.fnv1aAsync(iterations)) >>> 0;
        } finally {
          active--;
        }
      },
      close() {},
    };
  }
  if (impl === 'rust-ffi-sync') {
    if (!native) throw new Error('Native library required for rust-ffi-sync');
    return {
      mode: 'rust-ffi-sync',
      activeWorkers: 0,
      async runCpu(iterations: number): Promise<number> {
        return native.fnv1aSync(iterations) >>> 0;
      },
      close() {},
    };
  }
  throw new Error(`Unknown S5 IMPL: ${impl}`);
}
