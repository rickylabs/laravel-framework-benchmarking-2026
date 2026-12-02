import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { api } from "encore.dev/api";
import Redis from "ioredis";

interface WatcherStatsResponse {
  watchDir: string;
  mutationsIssued: number;
  eventsSeen: number;
  coalescedCount: number;
  p50Ms: number;
  p99Ms: number;
  settled: boolean;
}

interface CronStatsResponse {
  replicaId: string;
  localExecutions: number;
  totalClusterExecutions: number;
  distinctTicks: number;
  duplicateTickExecutions: number;
  jitterMs: { p50: number; p99: number };
}

const K_CRON_TICKS = "wave3:s6:encore:cron:ticks";
const K_CRON_TOTAL = "wave3:s6:encore:cron:total";
const K_CRON_DUPS = "wave3:s6:encore:cron:dups";

const LUA_RECORD_CRON_TICK = `
local added = redis.call("SADD", KEYS[1], ARGV[1])
if added == 0 then
  redis.call("INCR", KEYS[3])
  return 0
end
redis.call("INCR", KEYS[2])
return 1
`;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function calcPercentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Number(sorted[idx].toFixed(2));
}

function headerStr(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return String(val[0] ?? "");
  return typeof val === "string" ? val : "";
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendJson(resp: ServerResponse, status: number, body: unknown): void {
  resp.writeHead(status, { "Content-Type": "application/json" });
  resp.end(JSON.stringify(body));
}

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "wave3-webhook-secret";
const WATCH_DIR = process.env.WATCH_DIR || "/tmp/wave3-watch";
const CRON_INTERVAL_MS = parsePositiveInt(process.env.CRON_INTERVAL_MS, 500);
const REPLICA_ID =
  process.env.REPLICA_ID || process.env.HOSTNAME || os.hostname();
const REDIS_URL = process.env.REDIS_URL || "redis://redis:6379";

let redisClient: Redis | null = null;
let watcher: fs.FSWatcher | null = null;
let cronTimer: NodeJS.Timeout | null = null;
let stopped = false;

let mutationsIssued = 0;
let eventsSeen = 0;
let coalescedCount = 0;
let burstInProgress = false;
let lastEventAtMs = 0;
let settled = true;
let settleTimer: NodeJS.Timeout | null = null;
const lastMutationMsByFile = new Map<string, number>();
const debounceByFile = new Map<string, NodeJS.Timeout>();
const watchLatencies: number[] = [];

let localCronExecutions = 0;
const cronJitters: number[] = [];
let lastTickSeen = -1;

function getRedis(): Redis {
  if (!redisClient) {
    redisClient = new Redis(REDIS_URL, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: false,
    });
  }
  return redisClient;
}

function scheduleSettleCheck(): void {
  if (settleTimer) {
    clearTimeout(settleTimer);
  }
  settleTimer = setTimeout(() => {
    if (
      !burstInProgress &&
      debounceByFile.size === 0 &&
      performance.now() - lastEventAtMs >= 100
    ) {
      settled = true;
    } else {
      scheduleSettleCheck();
    }
  }, 120);
  settleTimer.unref();
}

function ensureWatcherStarted(): void {
  if (watcher) return;
  fs.mkdirSync(WATCH_DIR, { recursive: true });
  watcher = fs.watch(WATCH_DIR, (_eventType, filename) => {
    const name = typeof filename === "string" && filename ? filename : "default";
    eventsSeen++;
    lastEventAtMs = performance.now();
    settled = false;
    scheduleSettleCheck();

    const existing = debounceByFile.get(name);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      debounceByFile.delete(name);
      coalescedCount++;
      const writeMs = lastMutationMsByFile.get(name);
      if (writeMs !== undefined) {
        watchLatencies.push(Math.max(0, performance.now() - writeMs));
        if (watchLatencies.length > 2000) {
          watchLatencies.shift();
        }
      }
      scheduleSettleCheck();
    }, 25);
    timer.unref();
    debounceByFile.set(name, timer);
  });
}

function scheduleNextCronTick(): void {
  if (stopped) return;
  const now = Date.now();
  const curSlot = Math.floor(now / CRON_INTERVAL_MS);
  const nextSlot = curSlot <= lastTickSeen ? lastTickSeen + 1 : curSlot + 1;
  const targetMs = nextSlot * CRON_INTERVAL_MS + Math.floor(Math.random() * 4);
  const delay = Math.max(1, targetMs - now);

  cronTimer = setTimeout(() => {
    void runCronTick(nextSlot);
  }, delay);
  cronTimer.unref();
}

async function runCronTick(expectedSlot: number): Promise<void> {
  if (stopped) return;
  const now = Date.now();
  const slot = Math.max(expectedSlot, Math.floor(now / CRON_INTERVAL_MS));
  lastTickSeen = slot;
  const jitter = Math.max(0, now - slot * CRON_INTERVAL_MS);

  try {
    const redis = getRedis();
    const lockRes = await redis.set(
      `wave3:s6:encore:cron:lock:${slot}`,
      REPLICA_ID,
      "PX",
      Math.max(15_000, CRON_INTERVAL_MS * 10),
      "NX",
    );
    if (lockRes === "OK") {
      const recorded = await redis.eval(
        LUA_RECORD_CRON_TICK,
        3,
        K_CRON_TICKS,
        K_CRON_TOTAL,
        K_CRON_DUPS,
        String(slot),
      );
      if (Number(recorded) === 1) {
        localCronExecutions++;
        cronJitters.push(jitter);
      }
    }
  } catch {
    // Transient redis timeout will retry next slot.
  } finally {
    scheduleNextCronTick();
  }
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const ingestWebhook = api.raw(
  { expose: true, method: "POST", path: "/webhooks/ingest" },
  async (req: IncomingMessage, resp: ServerResponse): Promise<void> => {
    const sigHeader = headerStr(req.headers, "x-signature-256").trim();
    const tsHeader = headerStr(req.headers, "x-timestamp").trim();
    const deliveryId = headerStr(req.headers, "x-delivery-id").trim();

    if (!sigHeader || !tsHeader || !deliveryId) {
      sendJson(resp, 401, {
        code: "UNAUTHORIZED",
        message: "Missing webhook signature, timestamp, or delivery id.",
      });
      return;
    }

    const ts = Number.parseInt(tsHeader, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > 60) {
      sendJson(resp, 401, {
        code: "UNAUTHORIZED",
        message: "Stale or invalid webhook timestamp.",
      });
      return;
    }

    const rawBody = await readRawBody(req);
    const expectedHex = createHmac("sha256", WEBHOOK_SECRET)
      .update(rawBody)
      .digest("hex");
    const expectedHeader = `sha256=${expectedHex}`;

    const providedBuf = Buffer.from(sigHeader, "utf8");
    const expectedBuf = Buffer.from(expectedHeader, "utf8");
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      sendJson(resp, 401, {
        code: "UNAUTHORIZED",
        message: "Invalid webhook HMAC signature.",
      });
      return;
    }

    const setRes = await getRedis().set(
      `wave3:s6:encore:dlv:${deliveryId}`,
      "1",
      "EX",
      3600,
      "NX",
    );
    if (setRes === "OK") {
      sendJson(resp, 202, {
        accepted: true,
        deliveryId,
        duplicate: false,
      });
      return;
    }

    sendJson(resp, 200, {
      accepted: true,
      deliveryId,
      duplicate: true,
    });
  },
);

export const watcherBurst = api(
  { expose: true, method: "POST", path: "/watchers/burst" },
  async (params: {
    files?: number;
    mutations?: number;
  }): Promise<{ started: true; files: number; mutations: number }> => {
    ensureWatcherStarted();
    const fRaw = Number(params.files ?? 50);
    const mRaw = Number(params.mutations ?? 1000);
    const files =
      Number.isSafeInteger(fRaw) && fRaw >= 1 && fRaw <= 500 ? fRaw : 50;
    const mutations =
      Number.isSafeInteger(mRaw) && mRaw >= 1 && mRaw <= 10_000 ? mRaw : 1000;

    burstInProgress = true;
    settled = false;
    mutationsIssued += mutations;

    const batchSize = 25;
    try {
      for (let i = 0; i < mutations; i += batchSize) {
        const end = Math.min(mutations, i + batchSize);
        const ops: Array<Promise<void>> = [];
        for (let m = i; m < end; m++) {
          const name = `f-${m % files}.txt`;
          const full = path.join(WATCH_DIR, name);
          lastMutationMsByFile.set(name, performance.now());
          ops.push(fsp.writeFile(full, `${m}\n`));
        }
        await Promise.all(ops);
      }
    } finally {
      burstInProgress = false;
      lastEventAtMs = performance.now();
      scheduleSettleCheck();
    }

    return { started: true, files, mutations };
  },
);

export const watcherStats = api(
  { expose: true, method: "GET", path: "/watchers/stats" },
  async (): Promise<WatcherStatsResponse> => {
    return {
      watchDir: WATCH_DIR,
      mutationsIssued,
      eventsSeen,
      coalescedCount,
      p50Ms: calcPercentile(watchLatencies, 50),
      p99Ms: calcPercentile(watchLatencies, 99),
      settled,
    };
  },
);

export const cronStats = api(
  { expose: true, method: "GET", path: "/cron/stats" },
  async (): Promise<CronStatsResponse> => {
    const redis = getRedis();
    const [distinctTicks, totalCluster, dups] = await Promise.all([
      redis.scard(K_CRON_TICKS),
      redis.get(K_CRON_TOTAL),
      redis.get(K_CRON_DUPS),
    ]);
    return {
      replicaId: REPLICA_ID,
      localExecutions: localCronExecutions,
      totalClusterExecutions: Number(totalCluster ?? 0),
      distinctTicks: Number(distinctTicks ?? 0),
      duplicateTickExecutions: Number(dups ?? 0),
      jitterMs: {
        p50: calcPercentile(cronJitters, 50),
        p99: calcPercentile(cronJitters, 99),
      },
    };
  },
);

if (process.env.WAVE3_RUNTIME === "1" && isMainThread) {
  getRedis();
  ensureWatcherStarted();
  scheduleNextCronTick();

  const stop = () => {
    stopped = true;
    if (cronTimer) {
      clearTimeout(cronTimer);
      cronTimer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    for (const t of debounceByFile.values()) {
      clearTimeout(t);
    }
    debounceByFile.clear();
    watcher?.close();
    watcher = null;
    void redisClient?.quit().catch(() => {});
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
