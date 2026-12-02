/**
 * Shared latency percentile, throughput, and JSON output helpers for extended benchmarks.
 *
 * Uses the same (n - 1) * p / 100 linear interpolation formula as README.md / harness/analyze.ts.
 *
 * @module
 */

import { parseArgs } from '@std/cli/parse-args';

/** Computed summary statistics for latency samples in milliseconds. */
export interface LatencySummary {
  readonly count: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

/** Linear percentile interpolation at zero-based position (n - 1) * p / 100. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const value = lo === hi
    ? sorted[lo]!
    : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
  return Number(value.toFixed(4));
}

/** Summarize an array of millisecond durations. */
export function summarizeLatencies(samplesMs: readonly number[]): LatencySummary {
  if (samplesMs.length === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  let sum = 0;
  for (const val of sorted) sum += val;
  return {
    count: sorted.length,
    minMs: Number(sorted[0]!.toFixed(4)),
    meanMs: Number((sum / sorted.length).toFixed(4)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number(sorted[sorted.length - 1]!.toFixed(4)),
  };
}

/** Write JSON report to stdout and optionally to `--out <file>`. */
export async function emitBenchmarkResult(
  payload: unknown,
  args: readonly string[] = Deno.args,
): Promise<void> {
  const parsed = parseArgs(args, { string: ['out'] });
  const json = JSON.stringify(payload, null, 2);
  console.log(json);
  if (parsed.out) {
    const dir = parsed.out.slice(0, Math.max(0, parsed.out.lastIndexOf('/')));
    if (dir) {
      await Deno.mkdir(dir, { recursive: true });
    }
    await Deno.writeTextFile(parsed.out, `${json}\n`);
  }
}

/** Parse positive integer CLI flag with fallback default. */
export function parseIntFlag(
  args: readonly string[],
  flag: string,
  fallback: number,
): number {
  const parsed = parseArgs(args, { string: [flag] });
  const raw = parsed[flag];
  if (typeof raw !== 'string') return fallback;
  const num = Number.parseInt(raw, 10);
  return Number.isSafeInteger(num) && num > 0 ? num : fallback;
}
