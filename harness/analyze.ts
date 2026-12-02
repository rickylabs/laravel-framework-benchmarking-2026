import { parseArgs } from "jsr:@std/cli@1/parse-args";
import { exists } from "jsr:@std/fs@1/exists";
import { join, resolve } from "jsr:@std/path@1";
import { REPO_ROOT } from "./apps.ts";

export interface WindowStats {
  index: number;
  startIso: string;
  endIso: string;
  isFull: boolean;
  httpSuccesses: number;
  httpFailures: number;
  http5xx: number;
  timeouts1050: number;
  otherFailures: number;
  checksPassed: number;
  checksFailed: number;
  droppedIterations: number;
  durationsAll: number[];
  durationsExpected: number[];
}

export interface RoleStatsSummary {
  samples: number;
  peakCpuPct: number | null;
  avgCpuPct: number | null;
  peakMemMiB: number | null;
  avgMemMiB: number | null;
}

export interface RunAnalysis {
  app: string;
  label?: string;
  db?: string;
  profile: string;
  runNumber: number;
  runDir: string;
  startUtc: string;
  endUtc: string;
  durationSec: number;
  k6Version: string;
  imageSizeMB: number | null;
  imageSizeMiB: number | null;
  idleAppMemMiB: number | null;
  totals: {
    httpRequestsLoad: number;
    httpSuccessesLoad: number;
    httpFailuresLoad: number;
    http5xxLoad: number;
    timeouts1050Load: number;
    otherFailuresLoad: number;
    checksPassedLoad: number;
    checksFailedLoad: number;
    droppedIterationsAll: number;
    expectedLatencyP50Ms: number | null;
    expectedLatencyP95Ms: number | null;
    expectedLatencyP99Ms: number | null;
  };
  winningWindow: {
    index: number;
    rps: number;
    httpSuccesses: number;
    httpFailures: number;
    checksFailed: number;
    droppedIterations: number;
    p50Ms: number | null;
    p95Ms: number | null;
    p99Ms: number | null;
  } | null;
  resources: {
    app: RoleStatsSummary;
    proxy: RoleStatsSummary;
    db: RoleStatsSummary;
    k6: RoleStatsSummary;
  };
  sanityGates: {
    zeroCheckFailures: boolean;
    proxyCpuBelow50: boolean;
    k6CpuBelow70: boolean;
    k6PeakCpuUpToWinPct: number | null;
    allPassed: boolean;
  };
}

export interface AggregatedMetric {
  median: number | null;
  iqr: number | null;
  min: number | null;
  max: number | null;
}

export interface ProfileAggregation {
  app: string;
  label: string;
  db: string;
  profile: string;
  trials: number;
  imageSizeMB: number | null;
  idleAppMemMiB: AggregatedMetric;
  winningRps: AggregatedMetric;
  winningP50Ms: AggregatedMetric;
  winningP95Ms: AggregatedMetric;
  winningP99Ms: AggregatedMetric;
  totalHttpFailures: AggregatedMetric;
  totalChecksFailed: AggregatedMetric;
  totalDroppedIterations: AggregatedMetric;
  peakAppCpuPct: AggregatedMetric;
  peakAppMemMiB: AggregatedMetric;
  peakProxyCpuPct: AggregatedMetric;
  peakK6CpuPct: AggregatedMetric;
  sanityAllPassed: boolean;
}

export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeNumbers(values: (number | null)[]): AggregatedMetric {
  const nums = values.filter((v): v is number =>
    v !== null && Number.isFinite(v)
  ).sort((a, b) => a - b);
  if (nums.length === 0) {
    return { median: null, iqr: null, min: null, max: null };
  }
  const med = percentile(nums, 50)!;
  const q1 = percentile(nums, 25)!;
  const q3 = percentile(nums, 75)!;
  return {
    median: Number(med.toFixed(3)),
    iqr: Number((q3 - q1).toFixed(3)),
    min: Number(nums[0].toFixed(3)),
    max: Number(nums[nums.length - 1].toFixed(3)),
  };
}

function getOrCreateWindow(
  windows: Map<number, WindowStats>,
  idx: number,
  startMs: number,
  endMs: number,
): WindowStats {
  let w = windows.get(idx);
  if (!w) {
    const wStart = startMs + idx * 10_000;
    const wEnd = startMs + (idx + 1) * 10_000;
    w = {
      index: idx,
      startIso: new Date(wStart).toISOString(),
      endIso: new Date(wEnd).toISOString(),
      isFull: wEnd <= endMs,
      httpSuccesses: 0,
      httpFailures: 0,
      http5xx: 0,
      timeouts1050: 0,
      otherFailures: 0,
      checksPassed: 0,
      checksFailed: 0,
      droppedIterations: 0,
      durationsAll: [],
      durationsExpected: [],
    };
    windows.set(idx, w);
  }
  return w;
}

async function analyzeStatsJsonl(
  statsPath: string,
  startMs: number,
  endMs: number,
  winEndMs?: number,
): Promise<RunAnalysis["resources"] & { k6PeakCpuUpToWinPct: number | null }> {
  const empty = (): RoleStatsSummary => ({
    samples: 0,
    peakCpuPct: null,
    avgCpuPct: null,
    peakMemMiB: null,
    avgMemMiB: null,
  });
  const acc: Record<
    "app" | "proxy" | "db" | "k6",
    { cpus: number[]; mems: number[] }
  > = {
    app: { cpus: [], mems: [] },
    proxy: { cpus: [], mems: [] },
    db: { cpus: [], mems: [] },
    k6: { cpus: [], mems: [] },
  };
  const k6CpusUpToWin: number[] = [];
  if (await exists(statsPath)) {
    const raw = await Deno.readTextFile(statsPath);
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as {
          tsMs?: number;
          ts?: string;
          role?: "app" | "proxy" | "db" | "k6";
          cpuPct?: number;
          memMiB?: number;
        };
        const tsMs = row.tsMs ?? (row.ts ? Date.parse(row.ts) : NaN);
        if (!Number.isFinite(tsMs) || tsMs < startMs || tsMs > endMs) continue;
        if (!row.role || !(row.role in acc)) continue;
        if (typeof row.cpuPct === "number" && Number.isFinite(row.cpuPct)) {
          acc[row.role].cpus.push(row.cpuPct);
          if (row.role === "k6" && winEndMs !== undefined && tsMs <= winEndMs) {
            k6CpusUpToWin.push(row.cpuPct);
          }
        }
        if (typeof row.memMiB === "number" && Number.isFinite(row.memMiB)) {
          acc[row.role].mems.push(row.memMiB);
        }
      } catch {
        // ignore bad line
      }
    }
  }
  const summarizeRole = (
    bucket: { cpus: number[]; mems: number[] },
  ): RoleStatsSummary => {
    if (bucket.cpus.length === 0 && bucket.mems.length === 0) return empty();
    const peakCpu = bucket.cpus.length > 0 ? Math.max(...bucket.cpus) : null;
    const avgCpu = bucket.cpus.length > 0
      ? bucket.cpus.reduce((a, b) => a + b, 0) / bucket.cpus.length
      : null;
    const peakMem = bucket.mems.length > 0 ? Math.max(...bucket.mems) : null;
    const avgMem = bucket.mems.length > 0
      ? bucket.mems.reduce((a, b) => a + b, 0) / bucket.mems.length
      : null;
    return {
      samples: Math.max(bucket.cpus.length, bucket.mems.length),
      peakCpuPct: peakCpu !== null ? Number(peakCpu.toFixed(2)) : null,
      avgCpuPct: avgCpu !== null ? Number(avgCpu.toFixed(2)) : null,
      peakMemMiB: peakMem !== null ? Number(peakMem.toFixed(2)) : null,
      avgMemMiB: avgMem !== null ? Number(avgMem.toFixed(2)) : null,
    };
  };
  return {
    app: summarizeRole(acc.app),
    proxy: summarizeRole(acc.proxy),
    db: summarizeRole(acc.db),
    k6: summarizeRole(acc.k6),
    k6PeakCpuUpToWinPct: k6CpusUpToWin.length > 0
      ? Number(Math.max(...k6CpusUpToWin).toFixed(2))
      : null,
  };
}

export interface StreamedRunSamples {
  app: string;
  label?: string;
  db?: string;
  profile: string;
  runNumber: number;
  startUtc: string;
  endUtc: string;
  startMs: number;
  endMs: number;
  k6Version: string;
  meta: {
    app?: string;
    label?: string;
    db?: string;
    profile?: string;
    runNumber?: number;
    imageSizeMB?: number;
    imageSizeMiB?: number;
    idleAppMemMiB?: number | null;
  };
  orderedWindows: WindowStats[];
  totals: {
    httpSuccessesLoad: number;
    httpFailuresLoad: number;
    http5xxLoad: number;
    timeouts1050Load: number;
    otherFailuresLoad: number;
    checksPassedLoad: number;
    checksFailedLoad: number;
    droppedIterationsAll: number;
  };
  allExpectedDurations: number[];
}

export async function streamRunSamples(
  runDir: string,
): Promise<StreamedRunSamples> {
  const startUtc = (await Deno.readTextFile(join(runDir, "start-utc.txt")))
    .trim();
  const endUtc = (await Deno.readTextFile(join(runDir, "end-utc.txt"))).trim();
  const startMs = Date.parse(startUtc);
  const endMs = Date.parse(endUtc);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new Error(
      `Invalid timestamps in ${runDir}: start='${startUtc}', end='${endUtc}'`,
    );
  }

  let k6Version = "";
  if (await exists(join(runDir, "k6-version.txt"))) {
    k6Version = (await Deno.readTextFile(join(runDir, "k6-version.txt")))
      .trim();
  }

  let meta: StreamedRunSamples["meta"] = {};
  if (await exists(join(runDir, "meta.json"))) {
    meta = JSON.parse(await Deno.readTextFile(join(runDir, "meta.json")));
  }

  const parts = runDir.split(/[/\\]/).filter(Boolean);
  const app = meta.app ?? parts[parts.length - 3] ?? "unknown";
  const profile = meta.profile ?? parts[parts.length - 2] ?? "unknown";
  const runNumber = meta.runNumber ??
    (Number.parseInt(parts[parts.length - 1] ?? "1", 10) || 1);

  const windows = new Map<number, WindowStats>();
  let httpSuccessesLoad = 0;
  let httpFailuresLoad = 0;
  let http5xxLoad = 0;
  let timeouts1050Load = 0;
  let otherFailuresLoad = 0;
  let checksPassedLoad = 0;
  let checksFailedLoad = 0;
  let droppedIterationsAll = 0;
  const allExpectedDurations: number[] = [];

  const samplesGzPath = join(runDir, "samples.json.gz");
  const file = await Deno.open(samplesGzPath, { read: true });
  const textStream = file.readable
    .pipeThrough(new DecompressionStream("gzip"))
    .pipeThrough(new TextDecoderStream());

  let buffer = "";
  for await (const chunk of textStream) {
    buffer += chunk;
    let nlIdx = buffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      nlIdx = buffer.indexOf("\n");
      if (!line) continue;

      let point: {
        type?: string;
        metric?: string;
        data?: {
          time?: string;
          value?: number;
          tags?: Record<string, string>;
        };
      };
      try {
        point = JSON.parse(line);
      } catch {
        continue;
      }
      if (point.type !== "Point" || !point.data) continue;
      const metric = point.metric;
      if (
        metric !== "http_req_duration" &&
        metric !== "http_req_failed" &&
        metric !== "checks" &&
        metric !== "dropped_iterations"
      ) {
        continue;
      }
      const tMs = point.data.time ? Date.parse(point.data.time) : NaN;
      if (!Number.isFinite(tMs)) continue;
      const val = point.data.value ?? 0;
      const tags = point.data.tags ?? {};
      const winIdx = Math.max(0, Math.floor((tMs - startMs) / 10_000));

      if (metric === "dropped_iterations") {
        // README.md: sum dropped_iterations across ALL points without filtering by phase.
        droppedIterationsAll += val;
        const w = getOrCreateWindow(windows, winIdx, startMs, endMs);
        w.droppedIterations += val;
        continue;
      }

      if (tags.phase !== "load") continue;
      const w = getOrCreateWindow(windows, winIdx, startMs, endMs);

      if (metric === "http_req_failed") {
        if (val === 0) {
          httpSuccessesLoad++;
          w.httpSuccesses++;
        } else {
          httpFailuresLoad++;
          w.httpFailures++;
          const status = Number.parseInt(tags.status ?? "0", 10);
          if (status >= 500 && status < 600) {
            http5xxLoad++;
            w.http5xx++;
          } else if (tags.error_code === "1050") {
            timeouts1050Load++;
            w.timeouts1050++;
          } else {
            otherFailuresLoad++;
            w.otherFailures++;
          }
        }
      } else if (metric === "checks") {
        if (val === 1) {
          checksPassedLoad++;
          w.checksPassed++;
        } else {
          checksFailedLoad++;
          w.checksFailed++;
        }
      } else if (metric === "http_req_duration") {
        w.durationsAll.push(val);
        if (tags.expected_response === "true") {
          w.durationsExpected.push(val);
          allExpectedDurations.push(val);
        }
      }
    }
  }
  if (buffer.trim()) {
    try {
      const point = JSON.parse(buffer.trim()) as {
        type?: string;
        metric?: string;
        data?: { time?: string; value?: number; tags?: Record<string, string> };
      };
      if (
        point.type === "Point" && point.metric === "dropped_iterations" &&
        point.data
      ) {
        const val = point.data.value ?? 0;
        droppedIterationsAll += val;
      }
    } catch {
      // ignore trailing partial
    }
  }

  const orderedWindows = Array.from(windows.values()).sort((a, b) =>
    a.index - b.index
  );

  return {
    app,
    label: meta.label,
    db: meta.db,
    profile,
    runNumber,
    startUtc,
    endUtc,
    startMs,
    endMs,
    k6Version,
    meta,
    orderedWindows,
    totals: {
      httpSuccessesLoad,
      httpFailuresLoad,
      http5xxLoad,
      timeouts1050Load,
      otherFailuresLoad,
      checksPassedLoad,
      checksFailedLoad,
      droppedIterationsAll,
    },
    allExpectedDurations,
  };
}

export async function analyzeRunDir(runDir: string): Promise<RunAnalysis> {
  const {
    app,
    label,
    db,
    profile,
    runNumber,
    startUtc,
    endUtc,
    startMs,
    endMs,
    k6Version,
    meta,
    orderedWindows,
    totals: {
      httpSuccessesLoad,
      httpFailuresLoad,
      http5xxLoad,
      timeouts1050Load,
      otherFailuresLoad,
      checksPassedLoad,
      checksFailedLoad,
      droppedIterationsAll,
    },
    allExpectedDurations,
  } = await streamRunSamples(runDir);
  void label;
  void db;
  const fullWindows = orderedWindows.filter((w) => w.isFull);
  const candidatePool = fullWindows.length > 0 ? fullWindows : orderedWindows;

  let winner: WindowStats | null = null;
  if (profile === "ramp" || profile === "ceiling") {
    const zeroFail = candidatePool.filter((w) => w.httpFailures === 0);
    for (const w of zeroFail) {
      if (!winner || w.httpSuccesses > winner.httpSuccesses) {
        winner = w;
      }
    }
  } else {
    for (const w of candidatePool) {
      if (!winner || w.httpSuccesses > winner.httpSuccesses) {
        winner = w;
      }
    }
  }

  let winningWindow: RunAnalysis["winningWindow"] = null;
  if (winner) {
    const sorted = [...winner.durationsAll].sort((a, b) => a - b);
    winningWindow = {
      index: winner.index,
      rps: Number((winner.httpSuccesses / 10).toFixed(2)),
      httpSuccesses: winner.httpSuccesses,
      httpFailures: winner.httpFailures,
      checksFailed: winner.checksFailed,
      droppedIterations: winner.droppedIterations,
      p50Ms: percentile(sorted, 50) !== null
        ? Number(percentile(sorted, 50)!.toFixed(2))
        : null,
      p95Ms: percentile(sorted, 95) !== null
        ? Number(percentile(sorted, 95)!.toFixed(2))
        : null,
      p99Ms: percentile(sorted, 99) !== null
        ? Number(percentile(sorted, 99)!.toFixed(2))
        : null,
    };
  }

  allExpectedDurations.sort((a, b) => a - b);
  const winEndMs = winner ? startMs + (winner.index + 1) * 10_000 : undefined;
  const statsSummary = await analyzeStatsJsonl(
    join(runDir, "stats.jsonl"),
    startMs,
    endMs,
    winEndMs,
  );
  const resources: RunAnalysis["resources"] = {
    app: statsSummary.app,
    proxy: statsSummary.proxy,
    db: statsSummary.db,
    k6: statsSummary.k6,
  };

  // proxy and k6 each have --cpus=2.0 (200% max sum-across-vCPUs in docker stats).
  const zeroCheckFailures = checksFailedLoad === 0;
  const proxyCpuBelow50 = resources.proxy.peakCpuPct === null ||
    resources.proxy.peakCpuPct < 100;
  const k6CpuForSanity = profile === "ceiling"
    ? (statsSummary.k6PeakCpuUpToWinPct ?? resources.k6.peakCpuPct)
    : resources.k6.peakCpuPct;
  const k6CpuBelow70 = k6CpuForSanity === null || k6CpuForSanity < 140;

  return {
    app,
    label: meta.label,
    db: meta.db,
    profile,
    runNumber,
    runDir,
    startUtc,
    endUtc,
    durationSec: Number(((endMs - startMs) / 1000).toFixed(2)),
    k6Version,
    imageSizeMB: meta.imageSizeMB ?? null,
    imageSizeMiB: meta.imageSizeMiB ?? null,
    idleAppMemMiB: meta.idleAppMemMiB ?? null,
    totals: {
      httpRequestsLoad: httpSuccessesLoad + httpFailuresLoad,
      httpSuccessesLoad,
      httpFailuresLoad,
      http5xxLoad,
      timeouts1050Load,
      otherFailuresLoad,
      checksPassedLoad,
      checksFailedLoad,
      droppedIterationsAll,
      expectedLatencyP50Ms: allExpectedDurations.length
        ? Number(percentile(allExpectedDurations, 50)!.toFixed(2))
        : null,
      expectedLatencyP95Ms: allExpectedDurations.length
        ? Number(percentile(allExpectedDurations, 95)!.toFixed(2))
        : null,
      expectedLatencyP99Ms: allExpectedDurations.length
        ? Number(percentile(allExpectedDurations, 99)!.toFixed(2))
        : null,
    },
    winningWindow,
    resources,
    sanityGates: {
      zeroCheckFailures,
      proxyCpuBelow50,
      k6CpuBelow70,
      k6PeakCpuUpToWinPct: statsSummary.k6PeakCpuUpToWinPct,
      allPassed: zeroCheckFailures && proxyCpuBelow50 && k6CpuBelow70,
    },
  };
}

const NON_APP_RESULT_DIRS = new Set([
  "extended",
  "archive-v8-256mb",
  "archive-pre-fable-compiled",
  "ai-bench",
  "builds",
  "coldstart",
  "diagnostics",
]);

export async function discoverRunDirs(resultsRoot: string): Promise<string[]> {
  const dirs: string[] = [];
  if (!(await exists(resultsRoot))) return dirs;
  for await (const appEntry of Deno.readDir(resultsRoot)) {
    if (
      !appEntry.isDirectory ||
      NON_APP_RESULT_DIRS.has(appEntry.name) ||
      appEntry.name.startsWith("archive-")
    ) {
      continue;
    }
    const appDir = join(resultsRoot, appEntry.name);
    for await (const profEntry of Deno.readDir(appDir)) {
      if (!profEntry.isDirectory) continue;
      const profDir = join(appDir, profEntry.name);
      for await (const runEntry of Deno.readDir(profDir)) {
        if (!runEntry.isDirectory) continue;
        const runDir = join(profDir, runEntry.name);
        if (await exists(join(runDir, "samples.json.gz"))) {
          dirs.push(runDir);
        }
      }
    }
  }
  return dirs.sort();
}

function aggregateRuns(runs: RunAnalysis[]): ProfileAggregation[] {
  const groups = new Map<string, RunAnalysis[]>();
  for (const r of runs) {
    const key = `${r.app}::${r.profile}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const aggs: ProfileAggregation[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    aggs.push({
      app: first.app,
      label: first.label ?? first.app,
      db: first.db ?? "mysql",
      profile: first.profile,
      trials: group.length,
      imageSizeMB: first.imageSizeMB,
      idleAppMemMiB: summarizeNumbers(group.map((r) => r.idleAppMemMiB)),
      winningRps: summarizeNumbers(
        group.map((r) => r.winningWindow?.rps ?? null),
      ),
      winningP50Ms: summarizeNumbers(
        group.map((r) => r.winningWindow?.p50Ms ?? null),
      ),
      winningP95Ms: summarizeNumbers(
        group.map((r) => r.winningWindow?.p95Ms ?? null),
      ),
      winningP99Ms: summarizeNumbers(
        group.map((r) => r.winningWindow?.p99Ms ?? null),
      ),
      totalHttpFailures: summarizeNumbers(
        group.map((r) => r.totals.httpFailuresLoad),
      ),
      totalChecksFailed: summarizeNumbers(
        group.map((r) => r.totals.checksFailedLoad),
      ),
      totalDroppedIterations: summarizeNumbers(
        group.map((r) => r.totals.droppedIterationsAll),
      ),
      peakAppCpuPct: summarizeNumbers(
        group.map((r) => r.resources.app.peakCpuPct),
      ),
      peakAppMemMiB: summarizeNumbers(
        group.map((r) => r.resources.app.peakMemMiB),
      ),
      peakProxyCpuPct: summarizeNumbers(
        group.map((r) => r.resources.proxy.peakCpuPct),
      ),
      peakK6CpuPct: summarizeNumbers(
        group.map((r) => r.resources.k6.peakCpuPct),
      ),
      sanityAllPassed: group.every((r) => r.sanityGates.allPassed),
    });
  }
  return aggs.sort((a, b) =>
    a.profile.localeCompare(b.profile) ||
    (b.winningRps.median ?? 0) - (a.winningRps.median ?? 0)
  );
}

function fmt(m: AggregatedMetric | number | null, digits = 2): string {
  if (m === null) return "-";
  if (typeof m === "number") return m.toFixed(digits);
  if (m.median === null) return "-";
  if (m.iqr !== null && m.iqr > 0) {
    return `${m.median.toFixed(digits)} (IQR ${m.iqr.toFixed(digits)})`;
  }
  return m.median.toFixed(digits);
}

function renderMarkdown(
  aggs: ProfileAggregation[],
  runs: RunAnalysis[],
): string {
  const lines: string[] = [
    "# Framework Benchmark Summary",
    "",
    `Generated at: ${new Date().toISOString()}`,
    `Total runs analyzed: ${runs.length}`,
    "",
  ];
  const profiles = Array.from(new Set(aggs.map((a) => a.profile)));
  for (const profile of profiles) {
    lines.push(`## Profile: \`${profile}\``, "");
    lines.push(
      "| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |",
    );
    lines.push(
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    );
    for (const a of aggs.filter((x) => x.profile === profile)) {
      lines.push(
        `| ${a.app} | ${a.db} | ${a.trials} | ${fmt(a.winningRps)} | ${
          fmt(a.winningP50Ms)
        } | ${fmt(a.winningP95Ms)} | ${fmt(a.winningP99Ms)} | ${
          fmt(a.totalHttpFailures, 0)
        } | ${fmt(a.totalChecksFailed, 0)} | ${
          fmt(a.totalDroppedIterations, 0)
        } | ${fmt(a.peakAppCpuPct, 1)} | ${fmt(a.peakAppMemMiB, 1)} | ${
          fmt(a.idleAppMemMiB, 1)
        } | ${fmt(a.imageSizeMB, 1)} | ${
          a.sanityAllPassed ? "PASS" : "CHECK"
        } |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["results", "run-dir"],
    default: { results: "results" },
  });

  if (args["run-dir"]) {
    const analysis = await analyzeRunDir(resolve(REPO_ROOT, args["run-dir"]));
    console.log(JSON.stringify(analysis, null, 2));
    Deno.exit(0);
  }

  const resultsRoot = resolve(REPO_ROOT, args.results);
  const runDirs = await discoverRunDirs(resultsRoot);
  const runs: RunAnalysis[] = [];
  for (const dir of runDirs) {
    runs.push(await analyzeRunDir(dir));
  }
  const aggregations = aggregateRuns(runs);
  const summary = {
    generatedAt: new Date().toISOString(),
    runCount: runs.length,
    aggregations,
    runs,
  };
  await Deno.mkdir(resultsRoot, { recursive: true });
  await Deno.writeTextFile(
    join(resultsRoot, "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );
  const md = renderMarkdown(aggregations, runs);
  await Deno.writeTextFile(join(resultsRoot, "summary.md"), md);
  console.log(md);
}
