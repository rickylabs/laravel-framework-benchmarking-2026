/**
 * Phase F Wave F1 Track S4 (`@netscript/queue`): Event-Driven & Queue Backends.
 *
 * Switches strictly via `QUEUE_BACKEND`:
 *   - `deno-kv`  -> `@netscript/queue/adapters/kv-polling` + `@netscript/kv` `DenoKvAdapter` + `KvDeadLetterStore`
 *   - `garnet`   -> `@netscript/queue/adapters/redis` (`REDIS_URL` pointing to Garnet) + `RedisDeadLetterStore`
 *   - `redis`    -> `@netscript/queue/adapters/redis` (`REDIS_URL` pointing to Redis 7) + `RedisDeadLetterStore`
 *   - `postgres` -> `@netscript/queue/adapters/postgres` (`DATABASE_URL`) + `PostgresDeadLetterStore`
 */

import { DenoKvAdapter } from '@netscript/kv';
import {
  type DeadLetterRecord,
  type DeadLetterStorePort,
  type ListenOptions,
  type MessageContext,
  type MessageQueue,
  QueueProvider,
} from '@netscript/queue';
import { KvDeadLetterStore } from '@netscript/queue/adapters/kv-dead-letter-store';
import { KvPollingAdapter } from '@netscript/queue/adapters/kv-polling';
import { PostgresAdapter, type PostgresQueueClient } from '@netscript/queue/adapters/postgres';
import { PostgresDeadLetterStore } from '@netscript/queue/adapters/postgres-dead-letter-store';
import { RedisAdapter } from '@netscript/queue/adapters/redis';
import { RedisDeadLetterStore } from '@netscript/queue/adapters/redis-dead-letter-store';
import { dirname } from '@std/path';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { z } from 'zod';

const S4JobSchema = z.object({
  messageId: z.string().min(1),
  payload: z.unknown(),
  workMs: z.number().nonnegative().default(0),
  poison: z.boolean().default(false),
  enqueuedAtMs: z.number(),
});

type S4Job = z.infer<typeof S4JobSchema>;

export const EnqueueInputSchema = z.object({
  payload: z.unknown().optional(),
  workMs: z.number().min(0).max(60_000).optional(),
  poison: z.boolean().optional(),
});

type QueueBackendKind = 'deno-kv' | 'garnet' | 'redis' | 'postgres';

interface S4Persistence {
  recordEnqueued(): Promise<void>;
  recordProcessedOnce(messageId: string, latencyMs: number): Promise<boolean>;
  recordDeadLetterOnce(messageId: string): Promise<void>;
  readCounters(): Promise<{
    readonly enqueued: number;
    readonly processed: number;
    readonly deadLettered: number;
    readonly latencies: readonly number[];
  }>;
  close(): Promise<void>;
}

export interface S4Runtime {
  readonly backend: QueueBackendKind;
  readonly provider: QueueProvider;
  enqueue(input: z.infer<typeof EnqueueInputSchema>): Promise<{ readonly messageId: string }>;
  stats(): Promise<{
    readonly enqueued: number;
    readonly processed: number;
    readonly deadLettered: number;
    readonly inFlight: number;
    readonly latencyMs: { readonly p50: number; readonly p95: number; readonly p99: number };
  }>;
  dlq(): Promise<{
    readonly items: ReadonlyArray<{
      readonly messageId: string;
      readonly attempts: number;
      readonly lastError: string;
      readonly payload: unknown;
    }>;
  }>;
  close(): Promise<void>;
}

const QUEUE_NAME = 'wave1-s4';
const LATENCY_CAP = 2_000;

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function summarizeLatencies(samples: readonly number[]): {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
} {
  if (samples.length === 0) return { p50: 0, p95: 0, p99: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number((sorted[idx] ?? 0).toFixed(3));
  };
  return { p50: pick(0.50), p95: pick(0.95), p99: pick(0.99) };
}

class TrackingDeadLetterStore implements DeadLetterStorePort<S4Job> {
  constructor(
    private readonly inner: DeadLetterStorePort<S4Job>,
    private readonly persistence: S4Persistence,
  ) {}

  async append(record: DeadLetterRecord<S4Job>): Promise<void> {
    await this.inner.append(record);
    await this.persistence.recordDeadLetterOnce(record.payload.messageId);
  }

  async list(options?: { limit?: number }): Promise<DeadLetterRecord<S4Job>[]> {
    return await this.inner.list(options);
  }

  async reprocess(
    reenqueue: (record: DeadLetterRecord<S4Job>) => Promise<void>,
    options?: { limit?: number },
  ): Promise<number> {
    return await this.inner.reprocess(reenqueue, options);
  }

  async depth(): Promise<number> {
    return await this.inner.depth();
  }
}

async function createDenoKvPersistence(kv: Deno.Kv): Promise<S4Persistence> {
  const LAT_KEY: Deno.KvKey = ['wave1', 's4', 'latencies'];
  const ENQ_KEY: Deno.KvKey = ['wave1', 's4', 'enqueued'];
  const PROC_KEY: Deno.KvKey = ['wave1', 's4', 'processed'];
  const DLQ_KEY: Deno.KvKey = ['wave1', 's4', 'deadLettered'];
  const COUNT_KEY: Deno.KvKey = ['wave1', 's4', 'latencyCount'];

  for (const key of [ENQ_KEY, PROC_KEY, DLQ_KEY, COUNT_KEY]) {
    await kv.atomic().check({ key, versionstamp: null }).set(key, new Deno.KvU64(0n)).commit();
  }

  return {
    async recordEnqueued() {
      await kv.atomic().sum(ENQ_KEY, 1n).commit();
    },

    async recordProcessedOnce(messageId: string, latencyMs: number) {
      const doneKey: Deno.KvKey = ['wave1', 's4', 'done', messageId];
      const res = await kv.atomic()
        .check({ key: doneKey, versionstamp: null })
        .set(doneKey, 1)
        .sum(PROC_KEY, 1n)
        .commit();
      if (!res.ok) return false;

      const rounded = Math.round(Math.max(0, latencyMs) * 100) / 100;
      for (let attempt = 0; attempt < 5; attempt++) {
        const [latEntry, countEntry] = await kv.getMany<[number[], Deno.KvU64]>([
          LAT_KEY,
          COUNT_KEY,
        ]);
        const list = latEntry.value ? [...latEntry.value] : [];
        const total = Number(countEntry.value?.value ?? 0n) + 1;
        if (list.length < LATENCY_CAP) {
          list.push(rounded);
        } else {
          const replaceIdx = Math.floor(Math.random() * total);
          if (replaceIdx < LATENCY_CAP) list[replaceIdx] = rounded;
        }
        const latCommit = await kv.atomic()
          .check(latEntry)
          .check(countEntry)
          .set(LAT_KEY, list)
          .set(COUNT_KEY, new Deno.KvU64(BigInt(total)))
          .commit();
        if (latCommit.ok) break;
      }
      return true;
    },

    async recordDeadLetterOnce(messageId: string) {
      const seenKey: Deno.KvKey = ['wave1', 's4', 'dlq_seen', messageId];
      await kv.atomic()
        .check({ key: seenKey, versionstamp: null })
        .set(seenKey, 1)
        .sum(DLQ_KEY, 1n)
        .commit();
    },

    async readCounters() {
      const [enq, proc, dlq, lat] = await kv.getMany<
        [Deno.KvU64, Deno.KvU64, Deno.KvU64, number[]]
      >(
        [ENQ_KEY, PROC_KEY, DLQ_KEY, LAT_KEY],
      );
      return {
        enqueued: Number(enq.value?.value ?? 0n),
        processed: Number(proc.value?.value ?? 0n),
        deadLettered: Number(dlq.value?.value ?? 0n),
        latencies: lat.value ?? [],
      };
    },

    async close() {
      kv.close();
      await Promise.resolve();
    },
  };
}

function createRedisPersistence(redis: Redis): S4Persistence {
  const ENQ_KEY = 'wave1:s4:stats:enqueued';
  const PROC_KEY = 'wave1:s4:stats:processed';
  const DLQ_KEY = 'wave1:s4:stats:deadLettered';
  const DONE_SET = 'wave1:s4:done';
  const DLQ_SET = 'wave1:s4:dlq_seen';
  const LAT_LIST = 'wave1:s4:latencies';

  return {
    async recordEnqueued() {
      await redis.incr(ENQ_KEY);
    },

    async recordProcessedOnce(messageId: string, latencyMs: number) {
      const added = await redis.sadd(DONE_SET, messageId);
      if (added !== 1) return false;
      const rounded = Math.round(Math.max(0, latencyMs) * 100) / 100;
      const p = redis.pipeline();
      p.incr(PROC_KEY);
      p.rpush(LAT_LIST, String(rounded));
      p.ltrim(LAT_LIST, -LATENCY_CAP, -1);
      await p.exec();
      return true;
    },

    async recordDeadLetterOnce(messageId: string) {
      const added = await redis.sadd(DLQ_SET, messageId);
      if (added === 1) await redis.incr(DLQ_KEY);
    },

    async readCounters() {
      const [enqRaw, procRaw, dlqRaw, latRaw] = await Promise.all([
        redis.get(ENQ_KEY),
        redis.get(PROC_KEY),
        redis.get(DLQ_KEY),
        redis.lrange(LAT_LIST, 0, -1),
      ]);
      return {
        enqueued: Number.parseInt(enqRaw ?? '0', 10) || 0,
        processed: Number.parseInt(procRaw ?? '0', 10) || 0,
        deadLettered: Number.parseInt(dlqRaw ?? '0', 10) || 0,
        latencies: latRaw.map((x) => Number.parseFloat(x)).filter((n) => Number.isFinite(n)),
      };
    },

    async close() {
      await redis.quit().catch(() => redis.disconnect());
    },
  };
}

async function createPostgresPersistence(pool: Pool): Promise<S4Persistence> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "wave1_s4_counters" (
      "id" INTEGER PRIMARY KEY,
      "enqueued" BIGINT NOT NULL DEFAULT 0,
      "processed" BIGINT NOT NULL DEFAULT 0,
      "dead_lettered" BIGINT NOT NULL DEFAULT 0
    )
  `);
  await pool.query(
    `INSERT INTO "wave1_s4_counters" ("id", "enqueued", "processed", "dead_lettered")
     VALUES (1, 0, 0, 0) ON CONFLICT ("id") DO NOTHING`,
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "wave1_s4_done" (
      "message_id" TEXT PRIMARY KEY,
      "latency_ms" DOUBLE PRECISION NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "wave1_s4_dlq_seen" (
      "message_id" TEXT PRIMARY KEY
    )
  `);

  return {
    async recordEnqueued() {
      await pool.query(`UPDATE "wave1_s4_counters" SET "enqueued" = "enqueued" + 1 WHERE "id" = 1`);
    },

    async recordProcessedOnce(messageId: string, latencyMs: number) {
      const rounded = Math.round(Math.max(0, latencyMs) * 100) / 100;
      const res = await pool.query(
        `INSERT INTO "wave1_s4_done" ("message_id", "latency_ms") VALUES ($1, $2)
         ON CONFLICT ("message_id") DO NOTHING`,
        [messageId, rounded],
      );
      if ((res.rowCount ?? 0) !== 1) return false;
      await pool.query(
        `UPDATE "wave1_s4_counters" SET "processed" = "processed" + 1 WHERE "id" = 1`,
      );
      return true;
    },

    async recordDeadLetterOnce(messageId: string) {
      const res = await pool.query(
        `INSERT INTO "wave1_s4_dlq_seen" ("message_id") VALUES ($1) ON CONFLICT DO NOTHING`,
        [messageId],
      );
      if ((res.rowCount ?? 0) === 1) {
        await pool.query(
          `UPDATE "wave1_s4_counters" SET "dead_lettered" = "dead_lettered" + 1 WHERE "id" = 1`,
        );
      }
    },

    async readCounters() {
      const [cRes, lRes] = await Promise.all([
        pool.query<{ enqueued: string; processed: string; dead_lettered: string }>(
          `SELECT "enqueued", "processed", "dead_lettered" FROM "wave1_s4_counters" WHERE "id" = 1`,
        ),
        pool.query<{ latency_ms: number }>(
          `SELECT "latency_ms" FROM "wave1_s4_done" ORDER BY "created_at" DESC LIMIT $1`,
          [LATENCY_CAP],
        ),
      ]);
      const row = cRes.rows[0];
      return {
        enqueued: Number(row?.enqueued ?? 0),
        processed: Number(row?.processed ?? 0),
        deadLettered: Number(row?.dead_lettered ?? 0),
        latencies: lRes.rows.map((r: { latency_ms: number }) => Number(r.latency_ms)),
      };
    },

    async close() {
      await pool.end();
    },
  };
}

export async function startS4Runtime(): Promise<S4Runtime> {
  const backendRaw = (Deno.env.get('QUEUE_BACKEND') ?? 'deno-kv').trim().toLowerCase();
  const backend: QueueBackendKind =
    backendRaw === 'garnet' || backendRaw === 'redis' || backendRaw === 'postgres'
      ? backendRaw
      : 'deno-kv';
  const visibilityTimeoutMs = parsePositiveInt(Deno.env.get('QUEUE_VISIBILITY_TIMEOUT_MS'), 1500);
  const maxAttempts = parsePositiveInt(Deno.env.get('QUEUE_MAX_ATTEMPTS'), 3);
  const concurrency = parsePositiveInt(Deno.env.get('QUEUE_CONCURRENCY'), 16);

  let persistence: S4Persistence;
  let deadLetterStore: TrackingDeadLetterStore;
  let queues: MessageQueue<S4Job>[] = [];
  let primaryQueue: MessageQueue<S4Job>;
  let listenOptionsFactory: (signal: AbortSignal) => ListenOptions;

  if (backend === 'deno-kv') {
    const kvPath = (Deno.env.get('DENO_KV_PATH') ?? '/var/lib/wave1/s4.sqlite').trim();
    await Deno.mkdir(dirname(kvPath), { recursive: true });
    const rawKv = await Deno.openKv(kvPath);
    const watchableKv = new DenoKvAdapter(rawKv);
    persistence = await createDenoKvPersistence(rawKv);
    deadLetterStore = new TrackingDeadLetterStore(
      new KvDeadLetterStore<S4Job>({ queueName: QUEUE_NAME, kv: watchableKv }),
      persistence,
    );
    const kvQueue = new KvPollingAdapter<S4Job>({
      queueName: QUEUE_NAME,
      kv: watchableKv,
      pollInterval: 15,
      visibilityTimeout: visibilityTimeoutMs,
      maxRetries: Math.max(0, maxAttempts - 1),
      retryBaseDelay: 50,
      retryMaxDelay: 120,
      deadLetterStore,
    });
    primaryQueue = kvQueue;
    queues = [kvQueue];
    listenOptionsFactory = (signal) => ({
      concurrency,
      visibilityTimeout: visibilityTimeoutMs,
      signal,
    });
  } else if (backend === 'garnet' || backend === 'redis') {
    const redisUrl = (Deno.env.get('REDIS_URL') ?? 'redis://redis:6379').trim();
    const statsRedis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    const dlqRedis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    persistence = createRedisPersistence(statsRedis);
    deadLetterStore = new TrackingDeadLetterStore(
      new RedisDeadLetterStore<S4Job>({ commands: dlqRedis, queueName: QUEUE_NAME }),
      persistence,
    );
    const redisQueue = new RedisAdapter<S4Job>(redisUrl, QUEUE_NAME, undefined, deadLetterStore);
    primaryQueue = redisQueue;
    queues = [redisQueue];
    listenOptionsFactory = (signal) => ({
      concurrency,
      visibilityTimeout: visibilityTimeoutMs,
      maxDeliveries: maxAttempts,
      recoveryGrace: 50,
      pollIntervalMs: 10,
      signal,
    });
  } else {
    const dbUrl = (Deno.env.get('DATABASE_URL') ?? 'postgres://postgres:postgres@db:5432/chirper')
      .trim();
    const pool = new Pool({ connectionString: dbUrl, max: Math.max(8, concurrency + 4) });
    persistence = await createPostgresPersistence(pool);
    const pgClient = pool as unknown as PostgresQueueClient;
    deadLetterStore = new TrackingDeadLetterStore(
      new PostgresDeadLetterStore<S4Job>({
        client: pgClient,
        queueName: QUEUE_NAME,
        tableName: 'wave1_s4_queue',
      }),
      persistence,
    );
    queues = Array.from({ length: concurrency }, () =>
      new PostgresAdapter<S4Job>({
        client: pgClient,
        queueName: QUEUE_NAME,
        tableName: 'wave1_s4_queue',
        pollInterval: 15,
        visibilityTimeout: visibilityTimeoutMs,
        maxRetries: maxAttempts,
        deadLetterStore,
      }));
    primaryQueue = queues[0]!;
    listenOptionsFactory = (signal) => ({ visibilityTimeout: visibilityTimeoutMs, signal });
  }

  let inFlight = 0;
  const listenerAbort = new AbortController();

  const processJob = async (rawJob: S4Job, ctx: MessageContext): Promise<void> => {
    const job = S4JobSchema.parse(rawJob);
    inFlight++;
    try {
      if (job.poison) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        const errMessage = `Simulated poison failure (attempt ${ctx.deliveryCount})`;
        if (ctx.deliveryCount >= maxAttempts) {
          await ctx.nack({
            requeue: false,
            reason: 'max_attempts_exceeded',
            errorCode: 'POISON_JOB',
            errorMessage: errMessage,
          });
          return;
        }
        await ctx.nack({
          requeue: true,
          errorCode: 'POISON_JOB',
          errorMessage: errMessage,
        });
        return;
      }

      if (job.workMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, job.workMs));
      }

      const latencyMs = Math.max(0, Date.now() - job.enqueuedAtMs);
      await persistence.recordProcessedOnce(job.messageId, latencyMs);
    } finally {
      inFlight = Math.max(0, inFlight - 1);
    }
  };

  const listenerTasks = queues.map((q) =>
    q.listen(processJob, listenOptionsFactory(listenerAbort.signal)).catch((err) => {
      if (!listenerAbort.signal.aborted) {
        console.error(`[s4:${backend}] listener exited:`, err);
      }
    })
  );

  const provider = backend === 'deno-kv'
    ? QueueProvider.DenoKv
    : backend === 'postgres'
    ? QueueProvider.Postgres
    : QueueProvider.Redis;

  return {
    backend,
    provider,

    async enqueue(input) {
      const messageId = crypto.randomUUID();
      const job: S4Job = {
        messageId,
        payload: input.payload ?? {},
        workMs: input.workMs ?? 0,
        poison: input.poison === true,
        enqueuedAtMs: Date.now(),
      };
      await persistence.recordEnqueued();
      await primaryQueue.enqueue(job, { headers: { 'x-message-id': messageId } });
      return { messageId };
    },

    async stats() {
      const counters = await persistence.readCounters();
      return {
        enqueued: counters.enqueued,
        processed: counters.processed,
        deadLettered: counters.deadLettered,
        inFlight,
        latencyMs: summarizeLatencies(counters.latencies),
      };
    },

    async dlq() {
      const records = await deadLetterStore.list({ limit: 500 });
      return {
        items: records.map((rec) => ({
          messageId: rec.payload?.messageId ?? rec.messageId,
          attempts: rec.deliveryCount,
          lastError: rec.errorMessage ?? rec.reason ?? 'Dead lettered',
          payload: rec.payload?.payload ?? rec.payload,
        })),
      };
    },

    async close() {
      listenerAbort.abort();
      await Promise.allSettled(queues.map((q) => q.stop()));
      await Promise.allSettled(listenerTasks);
      await persistence.close();
    },
  };
}
