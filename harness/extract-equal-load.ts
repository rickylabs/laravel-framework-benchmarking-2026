import { parseArgs } from "jsr:@std/cli@1/parse-args";
import { resolve } from "jsr:@std/path@1";
import { REPO_ROOT } from "./apps.ts";
import {
  discoverRunDirs,
  percentile,
  streamRunSamples,
  type WindowStats,
} from "./analyze.ts";

/**
 * Equal-load matched-RPS latency extractor.
 *
 * `harness/run-app.ts` saves raw k6 NDJSON (`samples.json.gz`), `start-utc.txt`,
 * and `end-utc.txt` in each `results/<app>/<profile>/<run>/` directory.
 * This script reuses `streamRunSamples` from `harness/analyze.ts` to compute
 * non-overlapping 10-second windows from `start-utc.txt` (filtered to `phase=load`,
 * `dropped_iterations` across all points, `(n - 1) * p / 100` interpolation) and
 * aligns every app at matched offered/achieved RPS tiers (defaulting to
 * 50, 150, 250, 450, 500, 926, 975, 1139, 1450, 1975 RPS).
 */

export const DEFAULT_EQUAL_LOAD_TARGETS = [
  50,
  150,
  250,
  450,
  500,
  926,
  975,
  1139,
  1450,
  1975,
];

export interface WindowLatencyPoint {
  index: number;
  startIso: string;
  endIso: string;
  rps: number;
  httpSuccesses: number;
  httpFailures: number;
  http5xx: number;
  timeouts1050: number;
  checksFailed: number;
  droppedIterations: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  expectedP50Ms: number | null;
  expectedP95Ms: number | null;
  expectedP99Ms: number | null;
}

export interface RunWindowSeries {
  app: string;
  label: string;
  db: string;
  profile: string;
  runNumber: number;
  runDir: string;
  fullWindowCount: number;
  maxZeroFailRps: number;
  windows: WindowLatencyPoint[];
}

export interface TargetMatchEntry {
  app: string;
  label: string;
  db: string;
  profile: string;
  runNumber: number;
  targetRps: number;
  zeroFailMatch: WindowLatencyPoint | null;
  closestAnyMatch: WindowLatencyPoint | null;
}

export interface EqualLoadReport {
  generatedAt: string;
  resultsRoot: string;
  targets: number[];
  toleranceFraction: number;
  minToleranceRps: number;
  runCount: number;
  byDbAndProfile: Record<
    string,
    Record<string, TargetMatchEntry[]>
  >;
  runs: RunWindowSeries[];
}

function roundOrNull(v: number | null, digits = 2): number | null {
  return v === null ? null : Number(v.toFixed(digits));
}

export function summarizeWindow(w: WindowStats): WindowLatencyPoint {
  const sortedAll = [...w.durationsAll].sort((a, b) => a - b);
  const sortedExp = [...w.durationsExpected].sort((a, b) => a - b);
  return {
    index: w.index,
    startIso: w.startIso,
    endIso: w.endIso,
    rps: Number((w.httpSuccesses / 10).toFixed(2)),
    httpSuccesses: w.httpSuccesses,
    httpFailures: w.httpFailures,
    http5xx: w.http5xx,
    timeouts1050: w.timeouts1050,
    checksFailed: w.checksFailed,
    droppedIterations: w.droppedIterations,
    p50Ms: roundOrNull(percentile(sortedAll, 50)),
    p95Ms: roundOrNull(percentile(sortedAll, 95)),
    p99Ms: roundOrNull(percentile(sortedAll, 99)),
    expectedP50Ms: roundOrNull(percentile(sortedExp, 50)),
    expectedP95Ms: roundOrNull(percentile(sortedExp, 95)),
    expectedP99Ms: roundOrNull(percentile(sortedExp, 99)),
  };
}

export function pickClosestWindow(
  windows: WindowLatencyPoint[],
  targetRps: number,
  toleranceFraction: number,
  minToleranceRps: number,
  zeroFailOnly: boolean,
): WindowLatencyPoint | null {
  const maxDiff = Math.max(minToleranceRps, targetRps * toleranceFraction);
  let best: WindowLatencyPoint | null = null;
  let bestDiff = Infinity;
  for (const w of windows) {
    if (zeroFailOnly && w.httpFailures !== 0) continue;
    const diff = Math.abs(w.rps - targetRps);
    if (diff > maxDiff) continue;
    if (diff < bestDiff) {
      bestDiff = diff;
      best = w;
    }
  }
  return best;
}

export async function extractEqualLoadReport(opts: {
  resultsRoot: string;
  profiles?: Set<string>;
  targets?: number[];
  toleranceFraction?: number;
  minToleranceRps?: number;
}): Promise<EqualLoadReport> {
  const profiles = opts.profiles ?? new Set(["steady", "ramp", "ceiling"]);
  const targets = opts.targets ?? DEFAULT_EQUAL_LOAD_TARGETS;
  const toleranceFraction = opts.toleranceFraction ?? 0.12;
  const minToleranceRps = opts.minToleranceRps ?? 30;

  const runDirs = await discoverRunDirs(opts.resultsRoot);
  const runs: RunWindowSeries[] = [];

  for (const runDir of runDirs) {
    const streamed = await streamRunSamples(runDir);
    if (!profiles.has(streamed.profile)) continue;

    const full = streamed.orderedWindows.filter((w) => w.isFull);
    const pool = full.length > 0 ? full : streamed.orderedWindows;
    const windows = pool.map(summarizeWindow);
    const maxZeroFailRps = windows
      .filter((w) => w.httpFailures === 0)
      .reduce((max, w) => Math.max(max, w.rps), 0);

    runs.push({
      app: streamed.app,
      label: streamed.label ?? streamed.app,
      db: streamed.db ?? "mysql",
      profile: streamed.profile,
      runNumber: streamed.runNumber,
      runDir,
      fullWindowCount: full.length,
      maxZeroFailRps,
      windows,
    });
  }

  const byDbAndProfile: EqualLoadReport["byDbAndProfile"] = {};
  for (const run of runs) {
    const bucketKey = `${run.db}:${run.profile}`;
    if (!byDbAndProfile[bucketKey]) byDbAndProfile[bucketKey] = {};
    for (const targetRps of targets) {
      const targetKey = String(targetRps);
      if (!byDbAndProfile[bucketKey][targetKey]) {
        byDbAndProfile[bucketKey][targetKey] = [];
      }
      const zeroFailMatch = pickClosestWindow(
        run.windows,
        targetRps,
        toleranceFraction,
        minToleranceRps,
        true,
      );
      const closestAnyMatch = pickClosestWindow(
        run.windows,
        targetRps,
        toleranceFraction,
        minToleranceRps,
        false,
      );
      byDbAndProfile[bucketKey][targetKey].push({
        app: run.app,
        label: run.label,
        db: run.db,
        profile: run.profile,
        runNumber: run.runNumber,
        targetRps,
        zeroFailMatch,
        closestAnyMatch,
      });
    }
  }

  for (const profileBuckets of Object.values(byDbAndProfile)) {
    for (const entries of Object.values(profileBuckets)) {
      entries.sort((a, b) => {
        const aP50 = a.zeroFailMatch?.p50Ms ?? Infinity;
        const bP50 = b.zeroFailMatch?.p50Ms ?? Infinity;
        return aP50 - bP50 || a.app.localeCompare(b.app);
      });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    resultsRoot: opts.resultsRoot,
    targets,
    toleranceFraction,
    minToleranceRps,
    runCount: runs.length,
    byDbAndProfile,
    runs,
  };
}

function renderMatchedTable(report: EqualLoadReport): string {
  const lines: string[] = [
    "# Equal-Load Matched-RPS Latency",
    "",
    `Runs processed: ${report.runCount}`,
    "",
  ];
  for (
    const [bucketKey, targetMap] of Object.entries(report.byDbAndProfile).sort()
  ) {
    lines.push(`## ${bucketKey}`, "");
    for (const targetRps of report.targets) {
      const entries = (targetMap[String(targetRps)] ?? []).filter(
        (e) => e.zeroFailMatch !== null || e.closestAnyMatch !== null,
      );
      if (entries.length === 0) continue;
      lines.push(`### ~${targetRps} RPS`, "");
      lines.push(
        "| App | Run | Actual RPS | Fails | Drops | p50 (ms) | p95 (ms) | p99 (ms) |",
      );
      lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
      for (const e of entries) {
        const m = e.zeroFailMatch ?? e.closestAnyMatch!;
        lines.push(
          `| ${e.app} | ${e.runNumber} | ${
            m.rps.toFixed(1)
          } | ${m.httpFailures} | ${m.droppedIterations} | ${
            m.p50Ms ?? "-"
          } | ${m.p95Ms ?? "-"} | ${m.p99Ms ?? "-"} |`,
        );
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: [
      "results",
      "out",
      "profiles",
      "targets",
      "tolerance",
      "min-tolerance",
    ],
    default: {
      results: "results",
      out: "results/equal-load-latency.json",
      profiles: "steady,ramp,ceiling",
      tolerance: "0.12",
      "min-tolerance": "30",
    },
  });

  const resultsRoot = resolve(REPO_ROOT, args.results);
  const outPath = resolve(REPO_ROOT, args.out);
  const profiles = new Set(
    args.profiles.split(",").map((s) => s.trim()).filter(Boolean),
  );
  const targets = args.targets
    ? args.targets.split(",").map((s) => Number.parseFloat(s.trim())).filter(
      Number.isFinite,
    )
    : DEFAULT_EQUAL_LOAD_TARGETS;

  const report = await extractEqualLoadReport({
    resultsRoot,
    profiles,
    targets,
    toleranceFraction: Number.parseFloat(args.tolerance),
    minToleranceRps: Number.parseFloat(args["min-tolerance"]),
  });

  await Deno.mkdir(resolve(outPath, ".."), { recursive: true });
  await Deno.writeTextFile(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(renderMatchedTable(report));
  console.log(`Wrote ${outPath}`);
}
