import { randomUUID } from "node:crypto";
import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Queue, Worker, type ConnectionOptions, type Job } from "bullmq";
import Redis from "ioredis";

interface S4JobData {
  messageId: string;
  payload: unknown;
  workMs: number;
  poison: boolean;
  enqueuedAtMs: number;
}

export interface S4StatsResponse {
  enqueued: number;
  processed: number;
  deadLettered: number;
  inFlight: number;
  latencyMs: { p50: number; p95: number; p99: number };
}

export interface S4DlqItem {
  messageId: string;
  attempts: number;
  lastError: string;
  payload: unknown;
}

const K_ENQUEUED = "wave1:s4:enqueued";
const K_PROCESSED = "wave1:s4:processed";
const K_DEAD_LETTERED = "wave1:s4:dead_lettered";
const K_DONE_IDS = "wave1:s4:done_ids";
const K_LATENCIES = "wave1:s4:latencies";
const K_DLQ = "wave1:s4:dlq";

const LUA_MARK_PROCESSED = `
if redis.call("SADD", KEYS[1], ARGV[1]) == 1 then
  redis.call("INCR", KEYS[2])
  redis.call("LPUSH", KEYS[3], ARGV[2])
  redis.call("LTRIM", KEYS[3], 0, 1999)
  return 1
end
return 0
`;

const LUA_MARK_DLQ = `
if redis.call("SADD", KEYS[1], ARGV[1]) == 1 then
  redis.call("INCR", KEYS[2])
  redis.call("RPUSH", KEYS[3], ARGV[2])
  return 1
end
return 0
`;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function parseRedisConnection(redisUrl: string): ConnectionOptions {
  const u = new URL(redisUrl);
  const dbRaw = u.pathname.replace(/^\//, "");
  const db = dbRaw ? Number.parseInt(dbRaw, 10) : 0;
  return {
    host: u.hostname || "127.0.0.1",
    port: u.port ? Number.parseInt(u.port, 10) : 6379,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: Number.isFinite(db) ? db : 0,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

function calcPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Number(sorted[idx].toFixed(2));
}

@Injectable()
export class S4Service implements OnModuleInit, OnModuleDestroy {
  private readonly redisUrl = process.env.REDIS_URL || "redis://redis:6379";
  private readonly visibilityMs = parsePositiveInt(
    process.env.QUEUE_VISIBILITY_TIMEOUT_MS,
    1500,
  );
  private readonly maxAttempts = parsePositiveInt(
    process.env.QUEUE_MAX_ATTEMPTS,
    3,
  );
  private readonly concurrency = parsePositiveInt(
    process.env.QUEUE_CONCURRENCY,
    16,
  );

  private stateRedis!: Redis;
  private queue!: Queue<S4JobData>;
  private worker!: Worker<S4JobData>;

  async onModuleInit(): Promise<void> {
    const conn = parseRedisConnection(this.redisUrl);
    this.stateRedis = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });

    this.queue = new Queue<S4JobData>("wave1-s4", {
      connection: conn,
      defaultJobOptions: {
        attempts: this.maxAttempts,
        backoff: { type: "fixed", delay: 75 },
        removeOnComplete: true,
        removeOnFail: { count: 1000 },
      },
    });

    this.worker = new Worker<S4JobData>(
      "wave1-s4",
      async (job: Job<S4JobData>) => {
        const { messageId, payload, workMs, poison, enqueuedAtMs } = job.data;
        const attempt = job.attemptsMade + 1;

        if (poison) {
          const errMsg = `Poison job simulated failure (attempt ${attempt})`;
          if (attempt >= this.maxAttempts) {
            await this.markDlqOnce(messageId, attempt, errMsg, payload);
          }
          throw new Error(errMsg);
        }

        if (workMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, workMs));
        }

        const latencyMs = Math.max(0, Date.now() - enqueuedAtMs);
        await this.markProcessedOnce(messageId, latencyMs);
        return true;
      },
      {
        connection: conn,
        concurrency: this.concurrency,
        lockDuration: this.visibilityMs,
        lockRenewTime: Math.max(100, Math.floor(this.visibilityMs / 3)),
        stalledInterval: Math.max(100, Math.floor(this.visibilityMs / 2)),
        maxStalledCount: 10,
      },
    );

    this.worker.on("failed", (job, err) => {
      if (job && job.attemptsMade >= this.maxAttempts) {
        void this.markDlqOnce(
          job.data.messageId,
          job.attemptsMade,
          err?.message || "Job failed",
          job.data.payload,
        ).catch(() => {});
      }
    });

    await Promise.all([
      this.queue.waitUntilReady(),
      this.worker.waitUntilReady(),
    ]);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([
      this.worker?.close(),
      this.queue?.close(),
      this.stateRedis?.quit(),
    ]);
  }

  private async markProcessedOnce(
    messageId: string,
    latencyMs: number,
  ): Promise<void> {
    await this.stateRedis.eval(
      LUA_MARK_PROCESSED,
      3,
      K_DONE_IDS,
      K_PROCESSED,
      K_LATENCIES,
      messageId,
      latencyMs.toFixed(2),
    );
  }

  private async markDlqOnce(
    messageId: string,
    attempts: number,
    lastError: string,
    payload: unknown,
  ): Promise<void> {
    const item: S4DlqItem = { messageId, attempts, lastError, payload };
    await this.stateRedis.eval(
      LUA_MARK_DLQ,
      3,
      K_DONE_IDS,
      K_DEAD_LETTERED,
      K_DLQ,
      messageId,
      JSON.stringify(item),
    );
  }

  async enqueue(body: {
    payload?: unknown;
    workMs?: unknown;
    poison?: unknown;
  }): Promise<{ messageId: string }> {
    const messageId = randomUUID();
    const rawWorkMs = Number(body?.workMs ?? 0);
    const workMs = Number.isFinite(rawWorkMs) && rawWorkMs > 0 ? rawWorkMs : 0;
    const poison = Boolean(body?.poison);
    const payload = body?.payload ?? null;
    const enqueuedAtMs = Date.now();

    await Promise.all([
      this.stateRedis.incr(K_ENQUEUED),
      this.queue.add(
        "job",
        { messageId, payload, workMs, poison, enqueuedAtMs },
        {
          jobId: messageId,
          attempts: this.maxAttempts,
          backoff: { type: "fixed", delay: 75 },
          removeOnComplete: true,
          removeOnFail: { count: 1000 },
        },
      ),
    ]).catch(async (err) => {
      await this.stateRedis.decr(K_ENQUEUED).catch(() => {});
      throw err;
    });

    return { messageId };
  }

  async getStats(): Promise<S4StatsResponse> {
    const pipe = this.stateRedis.pipeline();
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
  }

  async getDlq(): Promise<{ items: S4DlqItem[] }> {
    const rawItems = await this.stateRedis.lrange(K_DLQ, 0, -1);
    const items = rawItems.map((raw) => JSON.parse(raw) as S4DlqItem);
    return { items };
  }
}
