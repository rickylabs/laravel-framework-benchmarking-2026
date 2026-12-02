import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { percentile } from "../../../../harness/analyze.ts";

export interface S4Stats {
  enqueued: number;
  processed: number;
  deadLettered: number;
  inFlight: number;
  latencyMs: { p50: number; p95: number; p99: number };
}

export interface S4DlqResponse {
  items: Array<{
    messageId: string;
    attempts: number;
    lastError: string;
    payload: unknown;
  }>;
}

export interface S4StepResult {
  targetRps: number;
  achievedRps: number;
  totalSent: number;
  okCount: number;
  errorCount: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  passedSlo: boolean;
}

export interface S4Result {
  track: "s4";
  baseUrl: string;
  ingestSteps: S4StepResult[];
  maxIngestRpsUnderP99: number;
  drainWork0: {
    batchSize: number;
    durationMs: number;
    drainRps: number;
    statsLatencyMs: { p50: number; p95: number; p99: number };
  };
  drainWork5: {
    batchSize: number;
    durationMs: number;
    drainRps: number;
    statsLatencyMs: { p50: number; p95: number; p99: number };
  };
  poisonDlq: {
    sent: number;
    foundInDlq: number;
    minAttempts: number;
    passed: boolean;
  };
  chaosKillRecovery?: {
    sent: number;
    recoveredProcessed: number;
    lost: number;
    duplicates: number;
    recoveryMs: number;
    passed: boolean;
  };
}

export interface S4Options {
  baseUrl: string;
  ingestSteps?: number[];
  stepDurationMs?: number;
  drainZeroCount?: number;
  drainFiveCount?: number;
  killCmd?: string;
  restartCmd?: string;
  refreshBaseUrl?: () => Promise<string>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`GET ${url} failed: ${res.status}`);
  }
  return await res.json() as T;
}

async function enqueueOne(
  baseUrl: string,
  body: { payload: unknown; workMs: number; poison?: boolean },
): Promise<{ status: number; messageId: string | null; latencyMs: number }> {
  const t0 = performance.now();
  try {
    const res = await fetch(`${baseUrl}/enqueue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const latencyMs = performance.now() - t0;
    const data = await res.json().catch(() => null) as {
      messageId?: string;
    } | null;
    return {
      status: res.status,
      messageId: data?.messageId ?? null,
      latencyMs,
    };
  } catch {
    return {
      status: 599,
      messageId: null,
      latencyMs: performance.now() - t0,
    };
  }
}

async function waitForProcessedDelta(
  baseUrl: string,
  targetProcessed: number,
  timeoutMs = 30_000,
): Promise<{ durationMs: number; stats: S4Stats }> {
  const t0 = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stats = await getJson<S4Stats>(`${baseUrl}/stats`);
    if (stats.processed >= targetProcessed && stats.inFlight === 0) {
      return { durationMs: performance.now() - t0, stats };
    }
    await sleep(25);
  }
  const last = await getJson<S4Stats>(`${baseUrl}/stats`);
  throw new Error(
    `Timed out waiting for S4 processed >= ${targetProcessed} & inFlight === 0 (got processed=${last.processed}, inFlight=${last.inFlight})`,
  );
}

async function runPacedIngest(
  baseUrl: string,
  targetRps: number,
  durationMs: number,
): Promise<S4StepResult> {
  const baseline = await getJson<S4Stats>(`${baseUrl}/stats`);
  const latencies: number[] = [];
  let okCount = 0;
  let errorCount = 0;
  const intervalMs = 1000 / targetRps;
  const pending: Promise<void>[] = [];
  const tStart = performance.now();
  let tick = 0;

  while (performance.now() - tStart < durationMs) {
    const due = tick * intervalMs;
    const elapsed = performance.now() - tStart;
    if (elapsed < due) {
      await sleep(due - elapsed);
    }
    if (performance.now() - tStart >= durationMs) break;
    const seq = tick++;
    pending.push(
      enqueueOne(baseUrl, { payload: { ingestSeq: seq }, workMs: 0 }).then(
        (r) => {
          latencies.push(r.latencyMs);
          if (r.status === 202 && r.messageId) okCount++;
          else errorCount++;
        },
      ),
    );
  }
  await Promise.all(pending);
  const actualDurationSec = (performance.now() - tStart) / 1000;
  const sorted = [...latencies].sort((a, b) => a - b);
  const p50Ms = Number((percentile(sorted, 50) ?? 0).toFixed(2));
  const p95Ms = Number((percentile(sorted, 95) ?? 0).toFixed(2));
  const p99Ms = Number((percentile(sorted, 99) ?? 0).toFixed(2));
  const achievedRps = Number(
    (okCount / Math.max(0.001, actualDurationSec)).toFixed(2),
  );

  if (okCount > 0) {
    await waitForProcessedDelta(baseUrl, baseline.processed + okCount, 30_000);
  }

  return {
    targetRps,
    achievedRps,
    totalSent: okCount + errorCount,
    okCount,
    errorCount,
    p50Ms,
    p95Ms,
    p99Ms,
    passedSlo: errorCount === 0 && p99Ms < 100 &&
      achievedRps >= targetRps * 0.9,
  };
}

async function runShell(
  cmd: string,
): Promise<{ code: number; stderr: string }> {
  const out = await new Deno.Command("sh", {
    args: ["-c", cmd],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
  };
}

export async function runS4(opts: S4Options): Promise<S4Result> {
  let baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) {
    throw new Error(`GET /up failed: ${up.status}`);
  }
  await up.arrayBuffer();

  const steps = opts.ingestSteps ?? [100, 250, 500, 1000, 2000];
  const stepDurationMs = opts.stepDurationMs ?? 3000;
  const ingestResults: S4StepResult[] = [];
  let maxIngestRpsUnderP99 = 0;

  for (const targetRps of steps) {
    const r = await runPacedIngest(baseUrl, targetRps, stepDurationMs);
    ingestResults.push(r);
    if (r.passedSlo) {
      maxIngestRpsUnderP99 = Math.max(maxIngestRpsUnderP99, r.achievedRps);
    }
  }

  // Drain benchmark at workMs=0
  const zeroBatch = opts.drainZeroCount ?? 500;
  const pre0 = await getJson<S4Stats>(`${baseUrl}/stats`);
  const t0 = performance.now();
  const res0 = await Promise.all(
    Array.from(
      { length: zeroBatch },
      (_, i) => enqueueOne(baseUrl, { payload: { zeroIdx: i }, workMs: 0 }),
    ),
  );
  const ok0 = res0.filter((r) => r.status === 202 && r.messageId).length;
  if (ok0 !== zeroBatch) {
    throw new Error(`workMs=0 burst accepted ${ok0}/${zeroBatch}`);
  }
  const done0 = await waitForProcessedDelta(
    baseUrl,
    pre0.processed + ok0,
    30_000,
  );
  const totalMs0 = performance.now() - t0;

  // Drain benchmark at workMs=5
  const fiveBatch = opts.drainFiveCount ?? 300;
  const pre5 = await getJson<S4Stats>(`${baseUrl}/stats`);
  const t5 = performance.now();
  const res5 = await Promise.all(
    Array.from(
      { length: fiveBatch },
      (_, i) => enqueueOne(baseUrl, { payload: { fiveIdx: i }, workMs: 5 }),
    ),
  );
  const ok5 = res5.filter((r) => r.status === 202 && r.messageId).length;
  if (ok5 !== fiveBatch) {
    throw new Error(`workMs=5 burst accepted ${ok5}/${fiveBatch}`);
  }
  const done5 = await waitForProcessedDelta(
    baseUrl,
    pre5.processed + ok5,
    45_000,
  );
  const totalMs5 = performance.now() - t5;

  // Poison 3-retry -> DLQ verification
  const preDlq = await getJson<S4Stats>(`${baseUrl}/stats`);
  const poisonIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const p = await enqueueOne(baseUrl, {
      payload: { poisonProbe: i },
      workMs: 0,
      poison: true,
    });
    if (p.status !== 202 || !p.messageId) {
      throw new Error(`Poison enqueue #${i} failed: status=${p.status}`);
    }
    poisonIds.push(p.messageId);
  }
  const dlqDeadline = Date.now() + 15_000;
  let foundPoison: S4DlqResponse["items"] = [];
  while (Date.now() < dlqDeadline) {
    const st = await getJson<S4Stats>(`${baseUrl}/stats`);
    const dlq = await getJson<S4DlqResponse>(`${baseUrl}/dlq`);
    foundPoison = dlq.items.filter((x) => poisonIds.includes(x.messageId));
    if (
      st.deadLettered >= preDlq.deadLettered + 3 &&
      foundPoison.length === 3 &&
      foundPoison.every((x) => x.attempts >= 3)
    ) {
      break;
    }
    await sleep(100);
  }
  const minAttempts = foundPoison.length > 0
    ? Math.min(...foundPoison.map((x) => x.attempts))
    : 0;
  const poisonPassed = foundPoison.length === 3 && minAttempts >= 3;
  if (!poisonPassed) {
    throw new Error(
      `Poison DLQ verification failed: found=${foundPoison.length}/3 minAttempts=${minAttempts}`,
    );
  }

  let chaosKillRecovery: S4Result["chaosKillRecovery"];
  if (opts.killCmd && opts.restartCmd) {
    const preKill = await getJson<S4Stats>(`${baseUrl}/stats`);
    const chaosCount = 12;
    const chaosResponses = await Promise.all(
      Array.from(
        { length: chaosCount },
        (_, i) =>
          enqueueOne(baseUrl, { payload: { chaosIdx: i }, workMs: 350 }),
      ),
    );
    const chaosOk = chaosResponses.filter((r) =>
      r.status === 202 && r.messageId
    ).length;
    if (chaosOk !== chaosCount) {
      throw new Error(`Chaos enqueue accepted ${chaosOk}/${chaosCount}`);
    }

    const kStart = performance.now();
    const kRes = await runShell(opts.killCmd);
    if (kRes.code !== 0) {
      throw new Error(`killCmd failed: ${kRes.stderr}`);
    }
    await sleep(250);
    const rRes = await runShell(opts.restartCmd);
    if (rRes.code !== 0) {
      throw new Error(`restartCmd failed: ${rRes.stderr}`);
    }
    if (opts.refreshBaseUrl) {
      baseUrl = (await opts.refreshBaseUrl()).replace(/\/+$/, "");
    }

    const upDeadline = Date.now() + 20_000;
    let upReady = false;
    while (Date.now() < upDeadline) {
      try {
        const u = await fetch(`${baseUrl}/up`);
        await u.arrayBuffer();
        if (u.status === 200) {
          upReady = true;
          break;
        }
      } catch {
        // retry
      }
      await sleep(150);
    }
    if (!upReady) {
      throw new Error("S4 /up did not recover after kill -9 + restart");
    }

    const expectedTotalProcessed = preKill.processed + chaosCount;
    await waitForProcessedDelta(
      baseUrl,
      expectedTotalProcessed,
      25_000,
    );
    await sleep(500);
    const settleStats = await getJson<S4Stats>(`${baseUrl}/stats`);
    const deltaProcessed = settleStats.processed - preKill.processed;
    const lost = Math.max(0, chaosCount - deltaProcessed);
    const duplicates = Math.max(0, deltaProcessed - chaosCount);
    chaosKillRecovery = {
      sent: chaosCount,
      recoveredProcessed: deltaProcessed,
      lost,
      duplicates,
      recoveryMs: Math.round(performance.now() - kStart),
      passed: lost === 0 && duplicates === 0,
    };
    if (!chaosKillRecovery.passed) {
      throw new Error(
        `S4 kill-9 recovery mismatch: sent=${chaosCount}, deltaProcessed=${deltaProcessed}`,
      );
    }
  }

  return {
    track: "s4",
    baseUrl,
    ingestSteps: ingestResults,
    maxIngestRpsUnderP99,
    drainWork0: {
      batchSize: zeroBatch,
      durationMs: Math.round(totalMs0),
      drainRps: Number(
        (zeroBatch / Math.max(0.001, totalMs0 / 1000)).toFixed(2),
      ),
      statsLatencyMs: done0.stats.latencyMs,
    },
    drainWork5: {
      batchSize: fiveBatch,
      durationMs: Math.round(totalMs5),
      drainRps: Number(
        (fiveBatch / Math.max(0.001, totalMs5 / 1000)).toFixed(2),
      ),
      statsLatencyMs: done5.stats.latencyMs,
    },
    poisonDlq: {
      sent: 3,
      foundInDlq: foundPoison.length,
      minAttempts,
      passed: poisonPassed,
    },
    chaosKillRecovery,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["base-url", "kill-cmd", "restart-cmd", "out"],
  });
  const baseUrl = String(args["base-url"] ?? "");
  if (!baseUrl) {
    console.error("Missing --base-url");
    Deno.exit(2);
  }
  const res = await runS4({
    baseUrl,
    killCmd: args["kill-cmd"] ? String(args["kill-cmd"]) : undefined,
    restartCmd: args["restart-cmd"] ? String(args["restart-cmd"]) : undefined,
  });
  const json = JSON.stringify(res, null, 2);
  if (args.out) await Deno.writeTextFile(String(args.out), json + "\n");
  console.log(json);
}
