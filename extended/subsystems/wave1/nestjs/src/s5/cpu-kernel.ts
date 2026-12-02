export function runCpuKernel(iterations: number): number {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < iterations; i++) {
    h ^= i >>> 0;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= h >>> 13;
  }
  return h >>> 0;
}
