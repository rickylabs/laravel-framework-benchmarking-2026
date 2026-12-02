import { randomUUID } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { api } from "encore.dev/api";
import Redis from "ioredis";

interface EnqueueRequest {
  payload?: unknown;
  workMs?: number;
  poison?: boolean;
}

interface EnqueueResponse {
  messageId: string;
}

interface S4StatsResponse {
  enqueued: number;
  processed: number;
  deadLettered: number;
  inFlight: number;
  latencyMs: { p50: number; p95: number; p99: number };
}

interface S4DlqItem {
  messageId: string;
  attempts: number;
  lastError: string;
  payload: unknown;
}

interface S4DlqResponse {
  items: S4DlqItem[];
}

interface StoredJob {
  messageId: string;
  payload: unknown;
  workMs: number;
  poison: boolean;
  enqueuedAtMs: number;
}

const K_ENQUEUED = "wave1:s4:encore:enqueued";
const K_PROCESSED = "wave1:s4:encore:processed";
const K_DEAD_LETTERED = "wave1:s4:encore:dead_lettered";
const K_READY = "wave1:s4:encore:ready";
const K_DELAYED = "wave1:s4:encore:delayed";
const K_INFLIGHT = "wave1:s4:encore:inflight";
const K_JOBS = "wave1:s4:encore:jobs";
const K_ATTEMPTS = "wave1:s4:encore:attempts";
const K_DONE_IDS = "wave1:s4:encore:done_ids";
const K_LATENCIES = "wave1:s4:encore:latencies";
const K_DLQ = "wave1:s4:encore:dlq";

// KEYS: [jobs, ready, enqueued]  ARGV: [id, jobJson]
const LUA_ENQUEUE = `
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
redis.call("RPUSH", KEYS[2], ARGV[1])
redis.call("INCR", KEYS[3])
return 1
`;

// KEYS: [ready, delayed, inflight, jobs, attempts]
// ARGV: [nowMs, leaseUntilMs, batchLimit]
const LUA_CLAIM = `
local nowMs = tonumber(ARGV[1])
local leaseUntilMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])

local dueDelayed = redis.call("ZRANGEBYSCORE", KEYS[2], "-inf", nowMs, "LIMIT", 0, limit)
for _, id in ipairs(dueDelayed) do
  redis.call("ZREM", KEYS[2], id)
  redis.call("RPUSH", KEYS[1], id)
end

local expired = redis.call("ZRANGEBYSCORE", KEYS[3], "-inf", nowMs, "LIMIT", 0, limit)
for _, id in ipairs(expired) do
  redis.call("ZREM", KEYS[3], id)
  redis.call("RPUSH", KEYS[1], id)
end

local out = {}
for i = 1, limit do
  local id = redis.call("LPOP", KEYS[1])
  if not id then
    break
  end
  redis.call("ZADD", KEYS[3], leaseUntilMs, id)
  local att = redis.call("HINCRBY", KEYS[5], id, 1)
  local jobJson = redis.call("HGET", KEYS[4], id)
  table.insert(out, id)
  table.insert(out, jobJson or "")
  table.insert(out, tostring(att))
end
return out
`;

// KEYS: [inflight, jobs, attempts, doneIds, processed, latencies]
// ARGV: [id1, lat1, id2, lat2, ...]
const LUA_COMPLETE_BATCH = `
local n = #ARGV
for i = 1, n, 2 do
  local id = ARGV[i]
  local lat = ARGV[i + 1]
  redis.call("ZREM", KEYS[1], id)
  redis.call("HDEL", KEYS[2], id)
  redis.call("HDEL", KEYS[3], id)
  if redis.call("SADD", KEYS[4], id) == 1 then
    redis.call("INCR", KEYS[5])
    redis.call("LPUSH", KEYS[6], lat)
  end
end
redis.call("LTRIM", KEYS[6], 0, 1999)
return 1
`;

// KEYS: [inflight, delayed, jobs, attempts, doneIds, deadLettered, dlq]
// ARGV: [id, maxAttempts, retryAtMs, dlqJson]
const LUA_RETRY_OR_DLQ = `
local id = ARGV[1]
local maxAttempts = tonumber(ARGV[2])
local retryAtMs = tonumber(ARGV[3])
local dlqJson = ARGV[4]

redis.call("ZREM", KEYS[1], id)
local att = tonumber(redis.call("HGET", KEYS[4], id) or "0")
if att >= maxAttempts then
  redis.call("HDEL", KEYS[3], id)
  redis.call("HDEL", KEYS[4], id)
  if redis.call("SADD", KEYS[5], id) == 1 then
    redis.call("INCR", KEYS[6])
    redis.call("RPUSH", KEYS[7], dlqJson)
  end
  return 2
end
redis.call("ZADD", KEYS[2], retryAtMs, id)
return 1
`;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function calcPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Number(sorted[idx].toFixed(2));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const VISIBILITY_MS = parsePositiveInt(process.env.QUEUE_VISIBILITY_TIMEOUT_MS, 1500);
const MAX_ATTEMPTS = parsePositiveInt(process.env.QUEUE_MAX_ATTEMPTS, 3);
const CONCURRENCY = parsePositiveInt(process.env.QUEUE_CONCURRENCY, 16);

let redisClient: Redis | null = null;
function getRedis(): Redis {
  if (!redisClient) {
    const url = process.env.REDIS_URL || "redis://redis:6379";
    redisClient = new Redis(url, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: false,
    });
  }
  return redisClient;
}

let activeExecs = 0;
let workerLoopActive = false;
let workerStopped = false;
let pumpScheduled = false;
let pollTimer: NodeJS.Timeout | null = null;

function schedulePump(): void {
  if (!workerLoopActive || workerStopped || pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    void pumpWorker();
  });
}

async function handleDelayedOrPoison(
  job: StoredJob,
  attempts: number,
): Promise<void> {
  const redis = getRedis();
  try {
    if (job.poison) {
      const errMsg = `Poison job simulated failure (attempt ${attempts})`;
      const dlqItem: S4DlqItem = {
        messageId: job.messageId,
        attempts,
        lastError: errMsg,
        payload: job.payload,
      };
      await redis.eval(
        LUA_RETRY_OR_DLQ,
        7,
        K_INFLIGHT,
        K_DELAYED,
        K_JOBS,
        K_ATTEMPTS,
        K_DONE_IDS,
        K_DEAD_LETTERED,
        K_DLQ,
        job.messageId,
        String(MAX_ATTEMPTS),
        String(Date.now() + 75),
        JSON.stringify(dlqItem),
      );
      return;
    }

    if (job.workMs > 0) {
      await sleep(job.workMs);
    }
    const latency = Math.max(0, Date.now() - job.enqueuedAtMs);
    await redis.eval(
      LUA_COMPLETE_BATCH,
      6,
      K_INFLIGHT,
      K_JOBS,
      K_ATTEMPTS,
      K_DONE_IDS,
      K_PROCESSED,
      K_LATENCIES,
      job.messageId,
      latency.toFixed(2),
    );
  } catch {
    // Visibility lease reclaim handles transient failures cleanly.
  } finally {
    activeExecs--;
    schedulePump();
  }
}

async function pumpWorker(): Promise<void> {
  if (!workerLoopActive || workerStopped) return;
  const redis = getRedis();

  while (!workerStopped && activeExecs < CONCURRENCY) {
    const capacity = CONCURRENCY - activeExecs;
    if (capacity <= 0) break;

    const nowMs = Date.now();
    const leaseUntilMs = nowMs + VISIBILITY_MS;
    let raw: unknown[];
    try {
      raw = (await redis.eval(
        LUA_CLAIM,
        5,
        K_READY,
        K_DELAYED,
        K_INFLIGHT,
        K_JOBS,
        K_ATTEMPTS,
        String(nowMs),
        String(leaseUntilMs),
        String(capacity),
      )) as unknown[];
    } catch {
      break;
    }

    if (!Array.isArray(raw) || raw.length === 0) {
      break;
    }

    const zeroCompleteArgs: string[] = [];
    for (let i = 0; i + 2 < raw.length; i += 3) {
      const id = String(raw[i]);
      const jsonStr = String(raw[i + 1] ?? "");
      const attempts = Number(raw[i + 2] ?? 1);
      if (!jsonStr) {
        zeroCompleteArgs.push(id, "0");
        continue;
      }
      const job = JSON.parse(jsonStr) as StoredJob;
      if (!job.poison && job.workMs <= 0) {
        const latency = Math.max(0, Date.now() - job.enqueuedAtMs);
        zeroCompleteArgs.push(id, latency.toFixed(2));
      } else {
        activeExecs++;
        void handleDelayedOrPoison(job, attempts);
      }
    }

    if (zeroCompleteArgs.length > 0) {
      try {
        await redis.eval(
          LUA_COMPLETE_BATCH,
          6,
          K_INFLIGHT,
          K_JOBS,
          K_ATTEMPTS,
          K_DONE_IDS,
          K_PROCESSED,
          K_LATENCIES,
          ...zeroCompleteArgs,
        );
      } catch {
        // Reclaim handles transient errors.
      }
    }
  }
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const enqueue = api(
  { expose: true, method: "POST", path: "/enqueue", tags: ["status:202"] },
  async (params: EnqueueRequest): Promise<EnqueueResponse> => {
    const messageId = randomUUID();
    const rawWorkMs = Number(params.workMs ?? 0);
    const workMs = Number.isFinite(rawWorkMs) && rawWorkMs > 0 ? rawWorkMs : 0;
    const poison = Boolean(params.poison);
    const job: StoredJob = {
      messageId,
      payload: params.payload ?? null,
      workMs,
      poison,
      enqueuedAtMs: Date.now(),
    };

    const redis = getRedis();
    await redis.eval(
      LUA_ENQUEUE,
      3,
      K_JOBS,
      K_READY,
      K_ENQUEUED,
      messageId,
      JSON.stringify(job),
    );

    schedulePump();
    return { messageId };
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<S4StatsResponse> => {
    const redis = getRedis();
    const pipe = redis.pipeline();
    pipe.mget(K_ENQUEUED, K_PROCESSED, K_DEAD_LETTERED);
    pipe.lrange(K_LATENCIES, 0, -1);
    const res = await pipe.exec();

    const counts = (res?.[0]?.[1] as Array<string | null> | undefined) ?? [];
    const latRaw = (res?.[1]?.[1] as string[] | undefined) ?? [];

    const enqueued = Number(counts[0] ?? 0);
    const processed = Number(counts[1] ?? 0);
    const deadLettered = Number(counts[2] ?? 0);
    const inFlight = Math.max(0, enqueued - processed - deadLettered);

    const samples = latRaw
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);

    return {
      enqueued,
      processed,
      deadLettered,
      inFlight,
      latencyMs: {
        p50: calcPercentile(samples, 50),
        p95: calcPercentile(samples, 95),
        p99: calcPercentile(samples, 99),
      },
    };
  },
);

export const dlq = api(
  { expose: true, method: "GET", path: "/dlq" },
  async (): Promise<S4DlqResponse> => {
    const redis = getRedis();
    const rawItems = await redis.lrange(K_DLQ, 0, -1);
    return {
      items: rawItems.map((raw) => JSON.parse(raw) as S4DlqItem),
    };
  },
);

if (process.env.WAVE1_RUNTIME === "1" && isMainThread) {
  workerLoopActive = true;
  void pumpWorker();
  pollTimer = setInterval(() => {
    void pumpWorker();
  }, 25);
  pollTimer.unref();

  const stop = () => {
    workerStopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    void redisClient?.quit();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
