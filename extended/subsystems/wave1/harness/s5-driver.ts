import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { percentile } from "../../../../harness/analyze.ts";

export interface S5Stats {
  cpuCompleted: number;
  ioCompleted: number;
  activeWorkers: number;
  workerMode: string;
}

export interface S5LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface S5IoTierResult {
  concurrency: number;
  requests: number;
  errors: number;
  rps: number;
  jobLatencyMs: S5LatencySummary;
  upProbeJitterMs: S5LatencySummary;
}

export interface S5Result {
  track: "s5";
  baseUrl: string;
  workerMode: string;
  idleUpMs: S5LatencySummary;
  cpuSaturation: {
    concurrency: number;
    iterations: number;
    requests: number;
    errors: number;
    digestConsistent: boolean;
    jobsPerSec: number;
    jobLatencyMs: S5LatencySummary;
    upProbeJitterMs: S5LatencySummary;
  };
  ioFanOut: S5IoTierResult[];
  finalStats: S5Stats;
}

export interface S5Options {
  baseUrl: string;
  cpuConcurrency?: number;
  cpuIterations?: number;
  cpuDurationMs?: number;
  ioTiers?: number[];
  ioDurationMs?: number;
  ioDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function summarizeLatencies(samples: number[]): S5LatencySummary {
  if (samples.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: Number((percentile(sorted, 50) ?? 0).toFixed(2)),
    p95: Number((percentile(sorted, 95) ?? 0).toFixed(2)),
    p99: Number((percentile(sorted, 99) ?? 0).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function probeUpLoop(
  baseUrl: string,
  stopSignal: { stop: boolean },
  intervalMs = 15,
): Promise<number[]> {
  const latencies: number[] = [];
  while (!stopSignal.stop) {
    const t0 = performance.now();
    try {
      const res = await fetch(`${baseUrl}/up`);
      await res.arrayBuffer();
      if (res.status === 200) {
        latencies.push(performance.now() - t0);
      }
    } catch {
      // record error tail penalty if timeout/error
    }
    if (!stopSignal.stop) await sleep(intervalMs);
  }
  return latencies;
}

export async function runS5(opts: S5Options): Promise<S5Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) {
    throw new Error(`GET /up failed: ${up.status}`);
  }
  await up.arrayBuffer();

  // 1. Baseline idle /up latency
  const idleStop = { stop: false };
  const idlePromise = probeUpLoop(baseUrl, idleStop, 15);
  await sleep(600);
  idleStop.stop = true;
  const idleUpMs = summarizeLatencies(await idlePromise);

  // 2. CPU saturation with concurrent /up main-thread jitter probe
  const cpuConc = opts.cpuConcurrency ?? 8;
  const cpuIters = opts.cpuIterations ?? 2_000_000;
  const cpuDurationMs = opts.cpuDurationMs ?? 4000;
  const cpuLatencies: number[] = [];
  let cpuRequests = 0;
  let cpuErrors = 0;
  const digests = new Set<number>();

  const cpuUpStop = { stop: false };
  const cpuUpPromise = probeUpLoop(baseUrl, cpuUpStop, 15);
  const tCpuStart = performance.now();
  await Promise.all(
    Array.from({ length: cpuConc }, async () => {
      while (performance.now() - tCpuStart < cpuDurationMs) {
        const t0 = performance.now();
        try {
          const res = await fetch(`${baseUrl}/jobs/cpu`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ iterations: cpuIters }),
          });
          const dt = performance.now() - t0;
          const body = await res.json().catch(() => null) as {
            ok?: boolean;
            digest?: number;
          } | null;
          if (
            res.status === 200 && body?.ok && typeof body.digest === "number"
          ) {
            cpuRequests++;
            cpuLatencies.push(dt);
            digests.add(body.digest);
          } else {
            cpuErrors++;
          }
        } catch {
          cpuErrors++;
        }
      }
    }),
  );
  const cpuElapsedSec = (performance.now() - tCpuStart) / 1000;
  cpuUpStop.stop = true;
  const cpuUpLatencies = await cpuUpPromise;

  if (cpuRequests === 0 || cpuErrors > 0 || digests.size !== 1) {
    throw new Error(
      `S5 CPU test failed: ok=${cpuRequests}, errors=${cpuErrors}, uniqueDigests=${digests.size}`,
    );
  }

  // 3. I/O fan-out tiers (c = 1, 8, 32, 128)
  const ioTiers = opts.ioTiers ?? [1, 8, 32, 128];
  const ioDurationMs = opts.ioDurationMs ?? 3000;
  const ioDelayMs = opts.ioDelayMs ?? 10;
  const ioResults: S5IoTierResult[] = [];

  for (const conc of ioTiers) {
    const ioLatencies: number[] = [];
    let reqs = 0;
    let errs = 0;
    const ioUpStop = { stop: false };
    const ioUpPromise = probeUpLoop(baseUrl, ioUpStop, 15);
    const tIoStart = performance.now();

    await Promise.all(
      Array.from({ length: conc }, async () => {
        while (performance.now() - tIoStart < ioDurationMs) {
          const t0 = performance.now();
          try {
            const res = await fetch(`${baseUrl}/jobs/io`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ delayMs: ioDelayMs }),
            });
            const dt = performance.now() - t0;
            const body = await res.json().catch(() => null) as
              | { ok?: boolean }
              | null;
            if (res.status === 200 && body?.ok) {
              reqs++;
              ioLatencies.push(dt);
            } else {
              errs++;
            }
          } catch {
            errs++;
          }
        }
      }),
    );
    const ioElapsedSec = (performance.now() - tIoStart) / 1000;
    ioUpStop.stop = true;
    const ioUpLatencies = await ioUpPromise;
    if (reqs === 0 || errs > 0) {
      throw new Error(`S5 I/O c=${conc} failed: ok=${reqs}, errs=${errs}`);
    }

    ioResults.push({
      concurrency: conc,
      requests: reqs,
      errors: errs,
      rps: Number((reqs / Math.max(0.001, ioElapsedSec)).toFixed(2)),
      jobLatencyMs: summarizeLatencies(ioLatencies),
      upProbeJitterMs: summarizeLatencies(ioUpLatencies),
    });
  }

  const statsRes = await fetch(`${baseUrl}/stats`);
  if (!statsRes.ok) {
    throw new Error(`GET /stats failed: ${statsRes.status}`);
  }
  const finalStats = await statsRes.json() as S5Stats;
  if (finalStats.cpuCompleted < cpuRequests) {
    throw new Error(
      `S5 stats mismatch: cpuCompleted=${finalStats.cpuCompleted} < ${cpuRequests}`,
    );
  }

  return {
    track: "s5",
    baseUrl,
    workerMode: finalStats.workerMode,
    idleUpMs,
    cpuSaturation: {
      concurrency: cpuConc,
      iterations: cpuIters,
      requests: cpuRequests,
      errors: cpuErrors,
      digestConsistent: digests.size === 1,
      jobsPerSec: Number(
        (cpuRequests / Math.max(0.001, cpuElapsedSec)).toFixed(2),
      ),
      jobLatencyMs: summarizeLatencies(cpuLatencies),
      upProbeJitterMs: summarizeLatencies(cpuUpLatencies),
    },
    ioFanOut: ioResults,
    finalStats,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["base-url", "out"],
  });
  const baseUrl = String(args["base-url"] ?? "");
  if (!baseUrl) {
    console.error("Missing --base-url");
    Deno.exit(2);
  }
  const res = await runS5({ baseUrl });
  const json = JSON.stringify(res, null, 2);
  if (args.out) await Deno.writeTextFile(String(args.out), json + "\n");
  console.log(json);
}
