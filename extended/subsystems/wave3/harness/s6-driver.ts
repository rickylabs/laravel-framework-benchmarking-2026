import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import {
  type BurstResult,
  runHttpBurst,
  sleep,
} from "../../shared/harness-lib.ts";

export interface S6WatcherStats {
  watchDir: string;
  mutationsIssued: number;
  eventsSeen: number;
  coalescedCount: number;
  p50Ms: number;
  p99Ms: number;
  settled: boolean;
}

export interface S6CronStats {
  replicaId: string;
  localExecutions: number;
  totalClusterExecutions: number;
  distinctTicks: number;
  duplicateTickExecutions: number;
  jitterMs: { p50: number; p99: number };
}

export interface S6Result {
  track: "s6";
  baseUrl: string;
  webhookChecks: {
    badSigStatus: number;
    staleTsStatus: number;
    firstDeliveryStatus: number;
    firstDuplicate: boolean;
    replayDuplicate: boolean;
    passed: boolean;
  };
  webhookLoad: BurstResult;
  watcherCheck: S6WatcherStats & {
    coalesceRatio: number;
    passed: boolean;
  };
  cronCheck: {
    ticksObserved: number;
    replica1Executions: number;
    replica2Executions: number;
    totalClusterExecutions: number;
    duplicateTickExecutions: number;
    jitterMs: { p50: number; p99: number };
    singletonPassed: boolean;
  };
  passed: boolean;
}

export interface S6Options {
  baseUrl: string;
  replica2BaseUrl?: string;
  webhookSecret?: string;
  webhookConcurrency?: number;
  webhookDurationMs?: number;
  watchFiles?: number;
  watchMutations?: number;
  cronWaitMs?: number;
}

async function hmacSha256Header(
  secret: string,
  rawBody: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const hex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

export async function runS6(opts: S6Options): Promise<S6Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const r2Url = opts.replica2BaseUrl?.replace(/\/+$/, "");
  const secret = opts.webhookSecret ?? "wave3-webhook-secret";

  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // 1. Webhook HMAC, replay window & idempotent delivery checks
  const testPayload = JSON.stringify({ event: "chirp.webhook", id: 1 });
  const nowSec = Math.floor(Date.now() / 1000);
  const validSig = await hmacSha256Header(secret, testPayload);

  const badSigRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-256": "sha256=deadbeef",
      "x-timestamp": String(nowSec),
      "x-delivery-id": `dlv-bad-${nowSec}`,
    },
    body: testPayload,
  });
  await badSigRes.arrayBuffer();

  const staleTsRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-256": validSig,
      "x-timestamp": String(nowSec - 180),
      "x-delivery-id": `dlv-stale-${nowSec}`,
    },
    body: testPayload,
  });
  await staleTsRes.arrayBuffer();

  const dlvId = `dlv-idemp-${Date.now()}`;
  const firstRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-256": validSig,
      "x-timestamp": String(nowSec),
      "x-delivery-id": dlvId,
    },
    body: testPayload,
  });
  const firstBody = await firstRes.json() as {
    accepted?: boolean;
    duplicate?: boolean;
  };

  const replayRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-256": validSig,
      "x-timestamp": String(nowSec),
      "x-delivery-id": dlvId,
    },
    body: testPayload,
  });
  const replayBody = await replayRes.json() as {
    accepted?: boolean;
    duplicate?: boolean;
  };

  const webhookChecks = {
    badSigStatus: badSigRes.status,
    staleTsStatus: staleTsRes.status,
    firstDeliveryStatus: firstRes.status,
    firstDuplicate: Boolean(firstBody.duplicate),
    replayDuplicate: Boolean(replayBody.duplicate),
    passed: badSigRes.status === 401 &&
      staleTsRes.status === 401 &&
      firstRes.status === 202 &&
      firstBody.duplicate === false &&
      (replayRes.status === 200 || replayRes.status === 202) &&
      replayBody.duplicate === true,
  };

  // 2. Valid HMAC webhook throughput burst
  const webhookLoad = await runHttpBurst({
    concurrency: opts.webhookConcurrency ?? 16,
    durationMs: opts.webhookDurationMs ?? 3000,
    requestFn: async (seq) => {
      const body = JSON.stringify({ event: "chirp.webhook", seq });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await hmacSha256Header(secret, body);
      const r = await fetch(`${baseUrl}/webhooks/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-256": sig,
          "x-timestamp": ts,
          "x-delivery-id": `dlv-burst-${ts}-${seq}`,
        },
        body,
      });
      await r.arrayBuffer();
      return r.status === 202;
    },
  });

  // 3. File watcher 1,000-mutation burst + debounce coalescing
  const files = opts.watchFiles ?? 50;
  const mutations = opts.watchMutations ?? 1000;
  const burstRes = await fetch(`${baseUrl}/watchers/burst`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ files, mutations }),
  });
  if (burstRes.status !== 200 && burstRes.status !== 202) {
    throw new Error(`POST /watchers/burst failed: ${burstRes.status}`);
  }
  await burstRes.arrayBuffer();

  let wStats: S6WatcherStats | null = null;
  const watchDeadline = Date.now() + 15_000;
  while (Date.now() < watchDeadline) {
    const sRes = await fetch(`${baseUrl}/watchers/stats`);
    if (sRes.status === 200) {
      const cand = await sRes.json() as S6WatcherStats;
      wStats = cand;
      if (cand.settled && cand.eventsSeen > 0) break;
    } else {
      await sRes.arrayBuffer();
    }
    await sleep(100);
  }
  if (!wStats) {
    throw new Error("Failed reading GET /watchers/stats");
  }
  const coalesceRatio = Number(
    (wStats.mutationsIssued / Math.max(1, wStats.coalescedCount)).toFixed(2),
  );
  const watcherCheck = {
    ...wStats,
    coalesceRatio,
    passed: wStats.settled &&
      wStats.eventsSeen > 0 &&
      wStats.coalescedCount >= 1 &&
      wStats.coalescedCount <= wStats.eventsSeen,
  };

  // 4. Distributed 2-replica singleton cron verification
  await sleep(opts.cronWaitMs ?? 3000);
  let r1Cron!: S6CronStats;
  let r2Cron: S6CronStats | null = null;
  let aligned = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const c1 = await fetch(`${baseUrl}/cron/stats`);
    r1Cron = await c1.json() as S6CronStats;
    if (r2Url) {
      const c2 = await fetch(`${r2Url}/cron/stats`);
      r2Cron = await c2.json() as S6CronStats;
      if (
        r1Cron.localExecutions + r2Cron.localExecutions ===
          Math.max(r1Cron.distinctTicks, r2Cron.distinctTicks)
      ) {
        aligned = true;
        break;
      }
      await sleep(120);
    } else {
      aligned = r1Cron.localExecutions <= r1Cron.distinctTicks;
      break;
    }
  }

  const r1Exec = r1Cron.localExecutions;
  const r2Exec = r2Cron ? r2Cron.localExecutions : 0;
  const distinctTicks = r2Cron
    ? Math.max(r1Cron.distinctTicks, r2Cron.distinctTicks)
    : r1Cron.distinctTicks;
  const dupTicks = r1Cron.duplicateTickExecutions +
    (r2Cron ? r2Cron.duplicateTickExecutions : 0);
  const totalExecs = r2Cron
    ? Math.max(r1Cron.totalClusterExecutions, r2Cron.totalClusterExecutions)
    : r1Cron.totalClusterExecutions;

  const cronCheck = {
    ticksObserved: distinctTicks,
    replica1Executions: r1Exec,
    replica2Executions: r2Exec,
    totalClusterExecutions: totalExecs,
    duplicateTickExecutions: dupTicks,
    jitterMs: r1Cron.jitterMs,
    singletonPassed: dupTicks === 0 &&
      distinctTicks >= 3 &&
      aligned &&
      totalExecs === distinctTicks,
  };

  const passed = webhookChecks.passed &&
    webhookLoad.errors === 0 &&
    watcherCheck.passed &&
    cronCheck.singletonPassed;

  return {
    track: "s6",
    baseUrl,
    webhookChecks,
    webhookLoad,
    watcherCheck,
    cronCheck,
    passed,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: [
      "url",
      "replica2-url",
      "secret",
      "concurrency",
      "duration-ms",
      "cron-wait-ms",
    ],
  });
  const out = await runS6({
    baseUrl: String(args.url ?? "http://127.0.0.1:8000"),
    replica2BaseUrl: args["replica2-url"]
      ? String(args["replica2-url"])
      : undefined,
    webhookSecret: args.secret ? String(args.secret) : undefined,
    webhookConcurrency: args.concurrency ? Number(args.concurrency) : undefined,
    webhookDurationMs: args["duration-ms"]
      ? Number(args["duration-ms"])
      : undefined,
    cronWaitMs: args["cron-wait-ms"] ? Number(args["cron-wait-ms"]) : undefined,
  });
  console.log(JSON.stringify(out, null, 2));
}
