/**
 * Deterministic 32-bit FNV-style compute kernel matching Phase F `SPEC.md` (`S5`).
 *
 * @module
 */

export const DEFAULT_CPU_ITERATIONS = 2_000_000;

export function runCpuKernel(iterations: number): number {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < iterations; i++) {
    h ^= i >>> 0;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= h >>> 13;
  }
  return h >>> 0;
}

/**
 * Self-contained ES module Web Worker source using the exact `runCpuKernel` implementation
 * so worker isolates execute identically under both `deno run` and `deno compile`.
 */
export const CPU_WORKER_DATA_URL = `data:application/javascript;charset=utf-8,${
  encodeURIComponent(`
const runCpuKernel = ${runCpuKernel.toString()};
self.onmessage = (event) => {
  const { id, iterations } = event.data;
  const t0 = performance.now();
  const digest = runCpuKernel(iterations);
  const durationMs = performance.now() - t0;
  self.postMessage({ id, digest, durationMs });
};
`)
}`;
