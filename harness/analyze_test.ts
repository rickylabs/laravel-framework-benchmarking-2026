import { assertEquals } from "jsr:@std/assert@1";
import { join } from "jsr:@std/path@1";
import { analyzeRunDir, discoverRunDirs, percentile } from "./analyze.ts";
import { extractEqualLoadReport } from "./extract-equal-load.ts";

Deno.test("percentile uses (n - 1) * p / 100 linear interpolation", () => {
  const sorted = [10, 20, 30, 40, 50];
  assertEquals(percentile(sorted, 0), 10);
  assertEquals(percentile(sorted, 50), 30);
  assertEquals(percentile(sorted, 25), 20);
  assertEquals(percentile(sorted, 95), 48);
  assertEquals(percentile(sorted, 100), 50);
  assertEquals(percentile([], 50), null);
});

async function writeGzLines(path: string, lines: unknown[]): Promise<void> {
  const ndjson = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  const stream = new Blob([ndjson]).stream().pipeThrough(
    new CompressionStream("gzip"),
  );
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  await Deno.writeFile(path, bytes);
}

Deno.test("analyzeRunDir matches README ramp and steady rules", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "analyze-test-" });
  try {
    const startIso = "2026-12-01T10:00:00.000Z";
    const endIso = "2026-12-01T10:00:30.500Z"; // 3 full 10s windows (0,1,2) + partial window 3

    // Build synthetic points:
    // Window 0 (00-10s): 3 success (phase=load), 0 fail, durations [10, 20, 30]
    // Window 1 (10-20s): 5 success, 1 fail (status 500), durations [100, 100, 100, 100, 100, 500], 2 dropped
    // Window 2 (20-30s): 4 success, 0 fail, durations [20, 40, 60, 80]
    // Window 3 (30-30.5s, partial): 10 success, 0 fail -> MUST be ignored as non-full window!
    // Plus 1 setup point (phase=setup) which MUST be ignored for requests/checks/durations,
    // and 1 dropped_iterations point without phase=load which MUST be summed!
    const points: unknown[] = [
      {
        type: "Point",
        metric: "http_req_failed",
        data: {
          time: "2026-12-01T10:00:00.100Z",
          value: 0,
          tags: { phase: "setup", status: "200" },
        },
      },
      {
        type: "Point",
        metric: "dropped_iterations",
        data: {
          time: "2026-12-01T10:00:12.000Z",
          value: 2,
          tags: { scenario: "feed_latest" },
        },
      },
      {
        type: "Point",
        metric: "dropped_iterations",
        data: {
          time: "2026-12-01T10:00:00.050Z",
          value: 1,
          tags: { phase: "setup" },
        },
      },
    ];

    const addReq = (
      t: string,
      dur: number,
      failed: 0 | 1,
      status = "200",
      extraTags: Record<string, string> = {},
    ) => {
      points.push({
        type: "Point",
        metric: "http_req_failed",
        data: {
          time: t,
          value: failed,
          tags: { phase: "load", status, ...extraTags },
        },
      });
      points.push({
        type: "Point",
        metric: "http_req_duration",
        data: {
          time: t,
          value: dur,
          tags: {
            phase: "load",
            status,
            expected_response: failed === 0 ? "true" : "false",
            ...extraTags,
          },
        },
      });
      points.push({
        type: "Point",
        metric: "checks",
        data: { time: t, value: failed === 0 ? 1 : 0, tags: { phase: "load" } },
      });
    };

    // Window 0: 3 successes
    addReq("2026-12-01T10:00:01.000Z", 10, 0);
    addReq("2026-12-01T10:00:02.000Z", 20, 0);
    addReq("2026-12-01T10:00:03.000Z", 30, 0);

    // Window 1: 5 successes + 1 5xx failure (busiest overall, NOT zero-failure!)
    for (let i = 0; i < 5; i++) {
      addReq(`2026-12-01T10:00:1${i}.000Z`, 100, 0);
    }
    addReq("2026-12-01T10:00:16.000Z", 500, 1, "500");

    // Window 2: 4 successes, 0 failures -> winner for ramp!
    addReq("2026-12-01T10:00:21.000Z", 20, 0);
    addReq("2026-12-01T10:00:22.000Z", 40, 0);
    addReq("2026-12-01T10:00:23.000Z", 60, 0);
    addReq("2026-12-01T10:00:24.000Z", 80, 0);

    // Window 3 (partial): 10 successes -> excluded!
    for (let i = 0; i < 10; i++) {
      addReq(`2026-12-01T10:00:30.${100 + i}Z`, 5, 0);
    }

    // Test ramp directory
    const rampDir = join(tmp, "test-app", "ramp", "1");
    await Deno.mkdir(rampDir, { recursive: true });
    await Deno.writeTextFile(join(rampDir, "start-utc.txt"), startIso + "\n");
    await Deno.writeTextFile(join(rampDir, "end-utc.txt"), endIso + "\n");
    await writeGzLines(join(rampDir, "samples.json.gz"), points);
    await Deno.writeTextFile(
      join(rampDir, "stats.jsonl"),
      [
        JSON.stringify({
          tsMs: Date.parse(startIso) - 5000,
          role: "app",
          cpuPct: 99,
          memMiB: 999,
        }), // out of range!
        JSON.stringify({
          tsMs: Date.parse(startIso) + 5000,
          role: "app",
          cpuPct: 45,
          memMiB: 120,
        }),
        JSON.stringify({
          tsMs: Date.parse(startIso) + 15000,
          role: "app",
          cpuPct: 80,
          memMiB: 150,
        }),
        JSON.stringify({
          tsMs: Date.parse(startIso) + 15000,
          role: "proxy",
          cpuPct: 85,
          memMiB: 30,
        }),
        JSON.stringify({
          tsMs: Date.parse(startIso) + 15000,
          role: "k6",
          cpuPct: 125,
          memMiB: 80,
        }),
      ].join("\n") + "\n",
    );

    const rampRes = await analyzeRunDir(rampDir);
    assertEquals(rampRes.winningWindow?.index, 2);
    assertEquals(rampRes.winningWindow?.rps, 0.4); // 4 / 10
    assertEquals(rampRes.totals.droppedIterationsAll, 3); // 2 + 1 across all points
    assertEquals(rampRes.totals.http5xxLoad, 1);
    assertEquals(rampRes.resources.app.peakCpuPct, 80); // 99 out-of-range ignored
    assertEquals(rampRes.resources.app.peakMemMiB, 150);
    assertEquals(rampRes.sanityGates.proxyCpuBelow50, true);
    assertEquals(rampRes.sanityGates.k6CpuBelow70, true);

    // Test ceiling directory: k6 is 110% up to winning window (win 0 here if win 0 wins, or win 2 -> 25s),
    // and spikes to 185% after winning window (29.5s > 30s? Wait: winner is window 2 ending at 30s;
    // test with winner at window 0 -> 10s, spike at 15s!)
    const ceilingDir = join(tmp, "test-app", "ceiling", "1");
    await Deno.mkdir(ceilingDir, { recursive: true });
    await Deno.writeTextFile(
      join(ceilingDir, "start-utc.txt"),
      startIso + "\n",
    );
    await Deno.writeTextFile(join(ceilingDir, "end-utc.txt"), endIso + "\n");
    const ceilPoints: unknown[] = [];
    // Window 0 (0-10s): 6 successes, 0 fail -> winner
    for (let i = 0; i < 6; i++) {
      ceilPoints.push({
        type: "Point",
        metric: "http_req_failed",
        data: {
          time: `2026-12-01T10:00:0${i}.000Z`,
          value: 0,
          tags: { phase: "load", status: "200" },
        },
      });
    }
    // Window 1 (10-20s): 8 successes + 1 fail -> post-saturation
    for (let i = 0; i < 8; i++) {
      ceilPoints.push({
        type: "Point",
        metric: "http_req_failed",
        data: {
          time: `2026-12-01T10:00:1${i}.000Z`,
          value: 0,
          tags: { phase: "load", status: "200" },
        },
      });
    }
    ceilPoints.push({
      type: "Point",
      metric: "http_req_failed",
      data: {
        time: "2026-12-01T10:00:19.000Z",
        value: 1,
        tags: { phase: "load", status: "500" },
      },
    });
    await writeGzLines(join(ceilingDir, "samples.json.gz"), ceilPoints);
    await Deno.writeTextFile(
      join(ceilingDir, "stats.jsonl"),
      [
        JSON.stringify({
          tsMs: Date.parse(startIso) + 5000,
          role: "k6",
          cpuPct: 110,
          memMiB: 90,
        }),
        JSON.stringify({
          tsMs: Date.parse(startIso) + 15000,
          role: "k6",
          cpuPct: 185,
          memMiB: 120,
        }),
      ].join("\n") + "\n",
    );
    const ceilRes = await analyzeRunDir(ceilingDir);
    assertEquals(ceilRes.winningWindow?.index, 0);
    assertEquals(ceilRes.resources.k6.peakCpuPct, 185);
    assertEquals(ceilRes.sanityGates.k6PeakCpuUpToWinPct, 110);
    assertEquals(ceilRes.sanityGates.k6CpuBelow70, true);

    // Test steady directory with identical data -> picks window 1 (5 successes, includes failure duration 500ms)
    const steadyDir = join(tmp, "test-app", "steady", "1");
    await Deno.mkdir(steadyDir, { recursive: true });
    await Deno.writeTextFile(join(steadyDir, "start-utc.txt"), startIso + "\n");
    await Deno.writeTextFile(join(steadyDir, "end-utc.txt"), endIso + "\n");
    await writeGzLines(join(steadyDir, "samples.json.gz"), points);
    await Deno.writeTextFile(join(steadyDir, "stats.jsonl"), "");

    const steadyRes = await analyzeRunDir(steadyDir);
    assertEquals(steadyRes.winningWindow?.index, 1);
    assertEquals(steadyRes.winningWindow?.rps, 0.5); // 5 / 10
    assertEquals(steadyRes.winningWindow?.p50Ms, 100);
    assertEquals(steadyRes.winningWindow?.p99Ms, 480); // sorted [100,100,100,100,100,500], idx = 5*0.99 = 4.95 -> 480

    // Verify discoverRunDirs skips non-app directories such as diagnostics/
    const diagDir = join(tmp, "diagnostics", "emfile-proof", "1");
    await Deno.mkdir(diagDir, { recursive: true });
    await Deno.writeTextFile(join(diagDir, "start-utc.txt"), startIso + "\n");
    await Deno.writeTextFile(join(diagDir, "end-utc.txt"), endIso + "\n");
    await writeGzLines(join(diagDir, "samples.json.gz"), points);
    const discovered = await discoverRunDirs(tmp);
    assertEquals(discovered.some((p) => p.includes("diagnostics")), false);
    assertEquals(discovered.length, 3);

    // Verify extractEqualLoadReport matches zero-fail and overloaded windows cleanly
    const equalReport = await extractEqualLoadReport({
      resultsRoot: tmp,
      profiles: new Set(["ramp"]),
      targets: [0.4, 0.5],
      toleranceFraction: 0.1,
      minToleranceRps: 0.02,
    });
    assertEquals(equalReport.runCount, 1);
    const t04 = equalReport.byDbAndProfile["mysql:ramp"]["0.4"][0];
    assertEquals(t04.zeroFailMatch?.index, 2);
    assertEquals(t04.zeroFailMatch?.p50Ms, 50);
    const t05 = equalReport.byDbAndProfile["mysql:ramp"]["0.5"][0];
    assertEquals(t05.zeroFailMatch, null);
    assertEquals(t05.closestAnyMatch?.index, 1);
    assertEquals(t05.closestAnyMatch?.httpFailures, 1);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
