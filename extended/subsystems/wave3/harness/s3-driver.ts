import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import {
  type LatencySummary,
  sleep,
  summarizeLatencies,
  waitForHttp200,
} from "../../shared/harness-lib.ts";

export interface S3Stats {
  completedSagas: number;
  compensatedSagas: number;
  runningSagas: number;
  reservedQuota: number;
  activeChirps: number;
  auditRecords: number;
  leakedQuota: number;
}

export interface S3SagaState {
  sagaId: string;
  chirpId: string;
  status: "completed" | "compensated" | "running";
  stepsCompleted: string[];
  compensatedSteps: string[];
  attempts: number;
}

export interface S3Result {
  track: "s3";
  baseUrl: string;
  happyLoad: {
    concurrency: number;
    durationMs: number;
    completed: number;
    errors: number;
    workflowsPerSec: number;
    transitionsPerSec: number;
    latencyMs: LatencySummary;
  };
  compensationCheck: {
    trials: number;
    compensatedCount: number;
    leakedQuota: number;
    latencyMs: LatencySummary;
    passed: boolean;
  };
  chaosKillRecovery?: {
    sagaId: string;
    finalStatus: string;
    recoveryMs: number;
    deltaCompleted: number;
    deltaActiveChirps: number;
    deltaAuditRecords: number;
    leakedQuota: number;
    passed: boolean;
  };
  finalStats: S3Stats;
  passed: boolean;
}

export interface S3Options {
  baseUrl: string;
  happyConcurrency?: number;
  happyDurationMs?: number;
  failCheckCount?: number;
  killCmd?: string;
  restartCmd?: string;
  refreshBaseUrl?: () => Promise<string>;
}

async function execShell(cmd: string): Promise<void> {
  const res = await new Deno.Command("sh", { args: ["-c", cmd] }).output();
  if (res.code !== 0) {
    throw new Error(
      `Command failed (${res.code}): ${cmd}\n${
        new TextDecoder().decode(res.stderr)
      }`,
    );
  }
}

async function fetchStats(baseUrl: string): Promise<S3Stats> {
  const res = await fetch(`${baseUrl}/stats`);
  if (res.status !== 200) {
    throw new Error(`GET /stats returned ${res.status}`);
  }
  return await res.json() as S3Stats;
}

async function runSagaAndAwait(
  baseUrl: string,
  payload: {
    chirpId: string;
    failStep3?: boolean;
    delayMs?: number;
    async?: boolean;
  },
  timeoutMs = 15_000,
): Promise<{ sagaId: string; status: string; elapsedMs: number }> {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/sagas/publish`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
    const txt = await res.text().catch(() => "");
    throw new Error(`POST /sagas/publish failed (${res.status}): ${txt}`);
  }
  const body = await res.json() as { sagaId?: string; status?: string };
  const sagaId = body.sagaId ?? "";
  let status = body.status ?? "running";
  const deadline = Date.now() + timeoutMs;

  while (status !== "completed" && status !== "compensated") {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out awaiting saga ${sagaId} (last status=${status})`,
      );
    }
    await sleep(25);
    const poll = await fetch(`${baseUrl}/sagas/${encodeURIComponent(sagaId)}`);
    if (poll.status === 200) {
      const s = await poll.json() as S3SagaState;
      status = s.status;
    } else {
      await poll.arrayBuffer();
    }
  }
  return { sagaId, status, elapsedMs: performance.now() - t0 };
}

export async function runS3(opts: S3Options): Promise<S3Result> {
  let baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // 1. Happy-path 3-step workflow burst
  const happyConc = opts.happyConcurrency ?? 16;
  const happyDur = opts.happyDurationMs ?? 4000;
  const happyLatencies: number[] = [];
  let happyCompleted = 0;
  let happyErrors = 0;
  let seq = 0;
  const tStart = performance.now();
  const stopAt = tStart + happyDur;

  await Promise.all(
    Array.from({ length: happyConc }, async () => {
      while (performance.now() < stopAt) {
        const id = ++seq;
        const chirpId = `s3-happy-${Date.now()}-${id}`;
        try {
          const r = await runSagaAndAwait(baseUrl, { chirpId });
          if (r.status === "completed") {
            happyCompleted++;
            happyLatencies.push(r.elapsedMs);
          } else {
            happyErrors++;
          }
        } catch {
          happyErrors++;
        }
      }
    }),
  );
  const elapsedSec = Math.max(0.001, (performance.now() - tStart) / 1000);
  const workflowsPerSec = Number((happyCompleted / elapsedSec).toFixed(2));
  const transitionsPerSec = Number(
    ((happyCompleted * 3) / elapsedSec).toFixed(2),
  );

  // 2. Compensation correctness across step-3 failures
  const failTrials = opts.failCheckCount ?? 25;
  const compLatencies: number[] = [];
  let compensatedCount = 0;
  const compIds: string[] = [];
  for (let i = 0; i < failTrials; i++) {
    const chirpId = `s3-comp-${Date.now()}-${i}`;
    const r = await runSagaAndAwait(baseUrl, { chirpId, failStep3: true });
    compLatencies.push(r.elapsedMs);
    if (r.status === "compensated") {
      compensatedCount++;
      compIds.push(r.sagaId);
    }
  }
  let compStepsOk = true;
  if (compIds.length > 0) {
    const detail = await fetch(
      `${baseUrl}/sagas/${encodeURIComponent(compIds[0])}`,
    );
    if (detail.status === 200) {
      const s = await detail.json() as S3SagaState;
      compStepsOk = s.compensatedSteps.length >= 2;
    }
  }
  const midStats = await fetchStats(baseUrl);
  const compensationCheck = {
    trials: failTrials,
    compensatedCount,
    leakedQuota: midStats.leakedQuota,
    latencyMs: summarizeLatencies(compLatencies),
    passed: compensatedCount === failTrials &&
      compStepsOk &&
      midStats.reservedQuota === 0 &&
      midStats.leakedQuota === 0 &&
      midStats.activeChirps === midStats.completedSagas,
  };

  // 3. Hard-kill mid-flight crash recovery
  let chaosKillRecovery: S3Result["chaosKillRecovery"];
  if (opts.killCmd && opts.restartCmd) {
    const before = await fetchStats(baseUrl);
    const crashChirp = `s3-crash-${Date.now()}`;
    const startRes = await fetch(`${baseUrl}/sagas/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chirpId: crashChirp, delayMs: 800, async: true }),
    });
    const startBody = await startRes.json() as { sagaId: string };
    const sagaId = startBody.sagaId;

    await sleep(150);
    await execShell(opts.killCmd);
    const tRecover = performance.now();
    await execShell(opts.restartCmd);
    if (opts.refreshBaseUrl) {
      baseUrl = (await opts.refreshBaseUrl()).replace(/\/+$/, "");
    }
    await waitForHttp200(`${baseUrl}/up`, 30_000);

    let finalStatus = "running";
    const recoverDeadline = Date.now() + 20_000;
    while (Date.now() < recoverDeadline) {
      const sRes = await fetch(
        `${baseUrl}/sagas/${encodeURIComponent(sagaId)}`,
      ).catch(() => null);
      if (sRes?.status === 200) {
        const s = await sRes.json() as S3SagaState;
        finalStatus = s.status;
        if (finalStatus === "completed") break;
      }
      await sleep(50);
    }
    const recoveryMs = Number((performance.now() - tRecover).toFixed(2));
    await sleep(150);
    const after = await fetchStats(baseUrl);

    const deltaCompleted = after.completedSagas - before.completedSagas;
    const deltaActiveChirps = after.activeChirps - before.activeChirps;
    const deltaAuditRecords = after.auditRecords - before.auditRecords;

    chaosKillRecovery = {
      sagaId,
      finalStatus,
      recoveryMs,
      deltaCompleted,
      deltaActiveChirps,
      deltaAuditRecords,
      leakedQuota: after.leakedQuota,
      passed: finalStatus === "completed" &&
        deltaCompleted === 1 &&
        deltaActiveChirps === 1 &&
        deltaAuditRecords === 1 &&
        after.reservedQuota === 0 &&
        after.leakedQuota === 0,
    };
  }

  const finalStats = await fetchStats(baseUrl);
  const passed = happyCompleted > 0 &&
    happyErrors === 0 &&
    compensationCheck.passed &&
    (chaosKillRecovery ? chaosKillRecovery.passed : true) &&
    finalStats.runningSagas === 0 &&
    finalStats.leakedQuota === 0;

  return {
    track: "s3",
    baseUrl,
    happyLoad: {
      concurrency: happyConc,
      durationMs: happyDur,
      completed: happyCompleted,
      errors: happyErrors,
      workflowsPerSec,
      transitionsPerSec,
      latencyMs: summarizeLatencies(happyLatencies),
    },
    compensationCheck,
    ...(chaosKillRecovery ? { chaosKillRecovery } : {}),
    finalStats,
    passed,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["url", "concurrency", "duration-ms", "kill-cmd", "restart-cmd"],
  });
  const out = await runS3({
    baseUrl: String(args.url ?? "http://127.0.0.1:8000"),
    happyConcurrency: args.concurrency ? Number(args.concurrency) : undefined,
    happyDurationMs: args["duration-ms"]
      ? Number(args["duration-ms"])
      : undefined,
    killCmd: args["kill-cmd"] ? String(args["kill-cmd"]) : undefined,
    restartCmd: args["restart-cmd"] ? String(args["restart-cmd"]) : undefined,
  });
  console.log(JSON.stringify(out, null, 2));
}
