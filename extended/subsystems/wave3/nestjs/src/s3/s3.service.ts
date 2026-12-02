import { randomUUID } from "node:crypto";
import {
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Queue, Worker, type ConnectionOptions, type Job } from "bullmq";
import { Pool, type PoolConfig } from "pg";

export interface SagaJobData {
  sagaId: string;
  chirpId: string;
  failStep3: boolean;
  delayMs: number;
}

export interface SagaStateDto {
  sagaId: string;
  chirpId: string;
  status: "completed" | "compensated" | "running";
  stepsCompleted: string[];
  compensatedSteps: string[];
  attempts: number;
}

export interface S3StatsDto {
  completedSagas: number;
  compensatedSagas: number;
  runningSagas: number;
  reservedQuota: number;
  activeChirps: number;
  auditRecords: number;
  leakedQuota: number;
}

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

function getPoolConfig(): PoolConfig {
  const databaseUrl = process.env.DATABASE_URL;
  const max = parsePositiveInt(process.env.DB_POOL_SIZE, 25);
  if (databaseUrl) {
    return { connectionString: databaseUrl, max };
  }
  return {
    host: process.env.DB_HOST || "db",
    port: parsePositiveInt(process.env.DB_PORT, 5432),
    user: process.env.DB_USERNAME || "postgres",
    password: process.env.DB_PASSWORD || "postgres",
    database: process.env.DB_DATABASE || "chirper",
    max,
  };
}

function parseStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

@Injectable()
export class S3Service implements OnModuleInit, OnModuleDestroy {
  private readonly redisUrl = process.env.REDIS_URL || "redis://redis:6379";
  private pool!: Pool;
  private queue!: Queue<SagaJobData>;
  private worker!: Worker<SagaJobData>;
  private readonly waiters = new Map<
    string,
    {
      resolve: (v: { sagaId: string; chirpId: string; status: string }) => void;
      reject: (e: unknown) => void;
    }
  >();

  async onModuleInit(): Promise<void> {
    this.pool = new Pool(getPoolConfig());
    const conn = parseRedisConnection(this.redisUrl);

    this.queue = new Queue<SagaJobData>("wave3-s3", {
      connection: conn,
      defaultJobOptions: {
        attempts: 3,
        removeOnComplete: true,
        removeOnFail: { count: 200 },
      },
    });

    this.worker = new Worker<SagaJobData>(
      "wave3-s3",
      async (job: Job<SagaJobData>) => {
        const res = await this.executeSaga(job.data);
        const w = this.waiters.get(job.data.sagaId);
        if (w) {
          this.waiters.delete(job.data.sagaId);
          w.resolve(res);
        }
        return res;
      },
      {
        connection: conn,
        concurrency: 24,
        lockDuration: 1500,
        lockRenewTime: 500,
        stalledInterval: 750,
        maxStalledCount: 10,
      },
    );

    this.worker.on("failed", (job, err) => {
      if (job) {
        const w = this.waiters.get(job.data.sagaId);
        if (w) {
          this.waiters.delete(job.data.sagaId);
          w.reject(err);
        }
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
      this.pool?.end(),
    ]);
  }

  private async executeSaga(
    data: SagaJobData,
  ): Promise<{ sagaId: string; chirpId: string; status: "completed" | "compensated" }> {
    const { sagaId, chirpId, failStep3, delayMs } = data;
    const runRes = await this.pool.query<{
      status: string;
      steps_completed: unknown;
    }>(
      `UPDATE saga_runs
       SET attempts = attempts + 1
       WHERE saga_id = $1
       RETURNING status, steps_completed`,
      [sagaId],
    );
    const runRow = runRes.rows[0];
    if (!runRow) {
      throw new Error(`Missing saga_runs row ${sagaId}`);
    }
    if (runRow.status === "completed" || runRow.status === "compensated") {
      return { sagaId, chirpId, status: runRow.status };
    }

    const steps = parseStringArray(runRow.steps_completed);

    if (!steps.includes("reserve_quota")) {
      await this.pool.query(
        `INSERT INTO saga_quota_reservations (chirp_id, saga_id, status)
         VALUES ($1, $2, 'reserved')
         ON CONFLICT (chirp_id) DO NOTHING`,
        [chirpId, sagaId],
      );
      steps.push("reserve_quota");
      await this.pool.query(
        `UPDATE saga_runs SET steps_completed = $2::jsonb WHERE saga_id = $1`,
        [sagaId, JSON.stringify(steps)],
      );
    }

    if (delayMs > 0 && !steps.includes("persist_chirp")) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    if (!steps.includes("persist_chirp")) {
      await this.pool.query(
        `INSERT INTO saga_chirps (chirp_id, saga_id, active)
         VALUES ($1, $2, TRUE)
         ON CONFLICT (chirp_id) DO NOTHING`,
        [chirpId, sagaId],
      );
      steps.push("persist_chirp");
      await this.pool.query(
        `UPDATE saga_runs SET steps_completed = $2::jsonb WHERE saga_id = $1`,
        [sagaId, JSON.stringify(steps)],
      );
    }

    if (failStep3) {
      const compSteps = ["release_chirp", "release_quota"];
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `UPDATE saga_chirps SET active = FALSE WHERE chirp_id = $1`,
          [chirpId],
        );
        await client.query(
          `UPDATE saga_quota_reservations SET status = 'released' WHERE chirp_id = $1`,
          [chirpId],
        );
        await client.query(
          `UPDATE saga_runs
           SET status = 'compensated',
               compensated_steps = $2::jsonb
           WHERE saga_id = $1`,
          [sagaId, JSON.stringify(compSteps)],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      return { sagaId, chirpId, status: "compensated" };
    }

    if (!steps.includes("notify_audit")) {
      steps.push("notify_audit");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO saga_audits (chirp_id, saga_id)
         VALUES ($1, $2)
         ON CONFLICT (chirp_id) DO NOTHING`,
        [chirpId, sagaId],
      );
      await client.query(
        `UPDATE saga_quota_reservations SET status = 'consumed' WHERE chirp_id = $1`,
        [chirpId],
      );
      await client.query(
        `UPDATE saga_runs
         SET status = 'completed',
             steps_completed = $2::jsonb
         WHERE saga_id = $1`,
        [sagaId, JSON.stringify(steps)],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    return { sagaId, chirpId, status: "completed" };
  }

  async publishSaga(body: {
    chirpId?: unknown;
    failStep3?: unknown;
    delayMs?: unknown;
    async?: unknown;
  }): Promise<{
    httpStatus: number;
    body: { sagaId: string; chirpId: string; status: string };
  }> {
    const chirpId =
      typeof body.chirpId === "string" && body.chirpId.trim().length > 0
        ? body.chirpId.trim()
        : randomUUID();
    const failStep3 = Boolean(body.failStep3);
    const rawDelay = Number(body.delayMs ?? 0);
    const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.trunc(rawDelay) : 0;
    const isAsync = Boolean(body.async) || delayMs > 0;

    const existing = await this.pool.query<{ saga_id: string; status: string }>(
      `SELECT saga_id, status FROM saga_runs WHERE chirp_id = $1 LIMIT 1`,
      [chirpId],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      return {
        httpStatus: row.status === "running" ? 202 : 200,
        body: { sagaId: row.saga_id, chirpId, status: row.status },
      };
    }

    const sagaId = randomUUID();
    const ins = await this.pool.query<{ saga_id: string; status: string }>(
      `INSERT INTO saga_runs (saga_id, chirp_id, status, fail_step3, delay_ms)
       VALUES ($1, $2, 'running', $3, $4)
       ON CONFLICT (chirp_id) DO NOTHING
       RETURNING saga_id, status`,
      [sagaId, chirpId, failStep3, delayMs],
    );
    if (ins.rowCount === 0) {
      const dup = await this.pool.query<{ saga_id: string; status: string }>(
        `SELECT saga_id, status FROM saga_runs WHERE chirp_id = $1 LIMIT 1`,
        [chirpId],
      );
      const row = dup.rows[0];
      return {
        httpStatus: row.status === "running" ? 202 : 200,
        body: { sagaId: row.saga_id, chirpId, status: row.status },
      };
    }

    if (isAsync) {
      await this.queue.add(
        "saga",
        { sagaId, chirpId, failStep3, delayMs },
        { jobId: sagaId },
      );
      return {
        httpStatus: 202,
        body: { sagaId, chirpId, status: "running" },
      };
    }

    const waitPromise = new Promise<{
      sagaId: string;
      chirpId: string;
      status: string;
    }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(sagaId);
        reject(new Error(`Saga ${sagaId} timed out waiting on worker`));
      }, 14_000);
      this.waiters.set(sagaId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });

    await this.queue.add(
      "saga",
      { sagaId, chirpId, failStep3, delayMs },
      { jobId: sagaId },
    );

    const finished = await waitPromise;
    return { httpStatus: 200, body: finished };
  }

  async getSaga(sagaId: string): Promise<SagaStateDto> {
    const res = await this.pool.query<{
      saga_id: string;
      chirp_id: string;
      status: "completed" | "compensated" | "running";
      steps_completed: unknown;
      compensated_steps: unknown;
      attempts: number;
    }>(
      `SELECT saga_id, chirp_id, status, steps_completed, compensated_steps, attempts
       FROM saga_runs
       WHERE saga_id = $1
       LIMIT 1`,
      [sagaId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundException({ code: "NOT_FOUND", message: "Saga not found" });
    }
    return {
      sagaId: row.saga_id,
      chirpId: row.chirp_id,
      status: row.status,
      stepsCompleted: parseStringArray(row.steps_completed),
      compensatedSteps: parseStringArray(row.compensated_steps),
      attempts: Number(row.attempts),
    };
  }

  async getStats(): Promise<S3StatsDto> {
    const res = await this.pool.query<{
      completed: number;
      compensated: number;
      running: number;
      reserved: number;
      active_chirps: number;
      audits: number;
    }>(`
      SELECT
        (SELECT COUNT(*)::int FROM saga_runs WHERE status = 'completed') AS completed,
        (SELECT COUNT(*)::int FROM saga_runs WHERE status = 'compensated') AS compensated,
        (SELECT COUNT(*)::int FROM saga_runs WHERE status = 'running') AS running,
        (SELECT COUNT(*)::int FROM saga_quota_reservations WHERE status = 'reserved') AS reserved,
        (SELECT COUNT(*)::int FROM saga_chirps WHERE active = TRUE) AS active_chirps,
        (SELECT COUNT(*)::int FROM saga_audits) AS audits
    `);
    const r = res.rows[0];
    const runningSagas = Number(r?.running ?? 0);
    const reservedQuota = Number(r?.reserved ?? 0);
    const leakedQuota =
      runningSagas === 0 ? reservedQuota : Math.max(0, reservedQuota - runningSagas);
    return {
      completedSagas: Number(r?.completed ?? 0),
      compensatedSagas: Number(r?.compensated ?? 0),
      runningSagas,
      reservedQuota,
      activeChirps: Number(r?.active_chirps ?? 0),
      auditRecords: Number(r?.audits ?? 0),
      leakedQuota,
    };
  }
}
