import { randomUUID } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { api } from "encore.dev/api";
import { SQLDatabase } from "encore.dev/storage/sqldb";

export const db = new SQLDatabase("chirper", {
  migrations: "./migrations",
});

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

interface ClaimedRow {
  id: string;
  payload: unknown;
  work_ms: number;
  poison: boolean;
  attempts: number;
  enqueued_at_ms: string | number | bigint;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function parseJsonField(raw: unknown): unknown {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const VISIBILITY_MS = parsePositiveInt(process.env.QUEUE_VISIBILITY_TIMEOUT_MS, 1500);
const MAX_ATTEMPTS = parsePositiveInt(process.env.QUEUE_MAX_ATTEMPTS, 3);
const CONCURRENCY = parsePositiveInt(process.env.QUEUE_CONCURRENCY, 16);

let schemaReady = false;
let schemaPromise: Promise<void> | null = null;

async function ensureSchema(): Promise<void> {
  if (schemaReady) return;
  if (schemaPromise) {
    return await schemaPromise;
  }
  schemaPromise = (async () => {
    await db.exec`
      CREATE TABLE IF NOT EXISTS queue_jobs (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        work_ms INT NOT NULL DEFAULT 0,
        poison BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INT NOT NULL DEFAULT 0,
        last_error TEXT NULL,
        available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        lease_until TIMESTAMPTZ NULL,
        enqueued_at_ms BIGINT NOT NULL,
        latency_ms DOUBLE PRECISION NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
    await db.exec`
      CREATE INDEX IF NOT EXISTS queue_jobs_claim_idx
        ON queue_jobs (available_at, created_at, id)
        WHERE status = 'pending'
    `;
    await db.exec`
      CREATE INDEX IF NOT EXISTS queue_jobs_lease_idx
        ON queue_jobs (lease_until)
        WHERE status = 'processing'
    `;
    await db.exec`
      CREATE INDEX IF NOT EXISTS queue_jobs_processed_created_idx
        ON queue_jobs (created_at DESC)
        WHERE status = 'processed'
    `;
    schemaReady = true;
  })().catch((err) => {
    schemaPromise = null;
    throw err;
  });
  return await schemaPromise;
}

let activeExecs = 0;
let workerLoopActive = false;
let workerStopped = false;
let pumpScheduled = false;
let wakeTimer: NodeJS.Timeout | null = null;

function schedulePump(): void {
  if (!workerLoopActive || workerStopped || pumpScheduled) {
    return;
  }
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    void pumpWorker();
  });
}

async function handleDelayedOrPoisonRow(row: ClaimedRow): Promise<void> {
  try {
    if (row.poison) {
      const errMsg = `Poison job simulated failure (attempt ${row.attempts})`;
      if (row.attempts >= MAX_ATTEMPTS) {
        await db.exec`
          UPDATE queue_jobs
          SET status = 'dlq',
              last_error = ${errMsg},
              lease_until = NULL
          WHERE id = ${row.id} AND status = 'processing'
        `;
      } else {
        await db.exec`
          UPDATE queue_jobs
          SET status = 'pending',
              last_error = ${errMsg},
              available_at = NOW() + (75 * INTERVAL '1 millisecond'),
              lease_until = NULL
          WHERE id = ${row.id} AND status = 'processing'
        `;
      }
      return;
    }

    if (row.work_ms > 0) {
      await sleep(row.work_ms);
    }
    const latencyMs = Math.max(0, Date.now() - Number(row.enqueued_at_ms));
    await db.exec`
      UPDATE queue_jobs
      SET status = 'processed',
          lease_until = NULL,
          latency_ms = ${latencyMs}::double precision
      WHERE id = ${row.id} AND status = 'processing'
    `;
  } catch {
    // Reclaim will recover after lease expiration on transient errors.
  } finally {
    activeExecs--;
    schedulePump();
  }
}

async function pumpWorker(): Promise<void> {
  if (!workerLoopActive || workerStopped) return;
  try {
    await ensureSchema();
  } catch {
    return;
  }

  while (!workerStopped && activeExecs < CONCURRENCY) {
    const capacity = CONCURRENCY - activeExecs;
    if (capacity <= 0) break;

    let claimed: ClaimedRow[];
    try {
      claimed = await db.queryAll<ClaimedRow>`
        WITH candidates AS (
          SELECT id
          FROM queue_jobs
          WHERE (status = 'pending' AND available_at <= NOW())
             OR (status = 'processing' AND lease_until <= NOW())
          ORDER BY available_at ASC, created_at ASC, id ASC
          LIMIT ${capacity}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE queue_jobs q
        SET status = 'processing',
            attempts = q.attempts + 1,
            lease_until = NOW() + (${VISIBILITY_MS}::int * INTERVAL '1 millisecond')
        FROM candidates
        WHERE q.id = candidates.id
        RETURNING q.id, q.payload, q.work_ms, q.poison, q.attempts, q.enqueued_at_ms
      `;
    } catch {
      break;
    }

    if (claimed.length === 0) {
      break;
    }

    const zeroBatch: Array<{ id: string; latency_ms: number }> = [];
    for (const row of claimed) {
      if (!row.poison && row.work_ms <= 0) {
        zeroBatch.push({
          id: row.id,
          latency_ms: Math.max(0, Date.now() - Number(row.enqueued_at_ms)),
        });
      } else {
        activeExecs++;
        void handleDelayedOrPoisonRow(row);
      }
    }

    if (zeroBatch.length > 0) {
      try {
        await db.exec`
          WITH done(id, latency_ms) AS (
            SELECT x.id, x.latency_ms
            FROM jsonb_to_recordset((${JSON.stringify(zeroBatch)}::text)::jsonb)
              AS x(id text, latency_ms double precision)
          )
          UPDATE queue_jobs q
          SET status = 'processed',
              lease_until = NULL,
              latency_ms = done.latency_ms
          FROM done
          WHERE q.id = done.id AND q.status = 'processing'
        `;
      } catch {
        // Lease reclaim will recover on transient DB error.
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
    await ensureSchema();
    const messageId = randomUUID();
    const rawWorkMs = Number(params.workMs ?? 0);
    const workMs = Number.isFinite(rawWorkMs) && rawWorkMs > 0 ? Math.trunc(rawWorkMs) : 0;
    const poison = Boolean(params.poison);
    const payloadJson = JSON.stringify(params.payload ?? null);
    const enqueuedAtMs = String(Date.now());

    await db.exec`
      INSERT INTO queue_jobs (id, payload, work_ms, poison, enqueued_at_ms)
      VALUES (${messageId}, (${payloadJson}::text)::jsonb, ${workMs}, ${poison}, (${enqueuedAtMs}::text)::bigint)
    `;

    schedulePump();
    return { messageId };
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<S4StatsResponse> => {
    await ensureSchema();
    const counts = await db.queryRow<{
      enqueued: number;
      processed: number;
      dead_lettered: number;
      in_flight: number;
    }>`
      SELECT
        COUNT(*)::int AS enqueued,
        COUNT(*) FILTER (WHERE status = 'processed')::int AS processed,
        COUNT(*) FILTER (WHERE status = 'dlq')::int AS dead_lettered,
        COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS in_flight
      FROM queue_jobs
    `;

    const pct = await db.queryRow<{ p50: number; p95: number; p99: number }>`
      SELECT
        COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY latency_ms), 0)::double precision AS p50,
        COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::double precision AS p95,
        COALESCE(percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms), 0)::double precision AS p99
      FROM (
        SELECT latency_ms
        FROM queue_jobs
        WHERE status = 'processed'
        ORDER BY created_at DESC
        LIMIT 2000
      ) sub
    `;

    return {
      enqueued: Number(counts?.enqueued ?? 0),
      processed: Number(counts?.processed ?? 0),
      deadLettered: Number(counts?.dead_lettered ?? 0),
      inFlight: Number(counts?.in_flight ?? 0),
      latencyMs: {
        p50: Number(Number(pct?.p50 ?? 0).toFixed(2)),
        p95: Number(Number(pct?.p95 ?? 0).toFixed(2)),
        p99: Number(Number(pct?.p99 ?? 0).toFixed(2)),
      },
    };
  },
);

export const dlq = api(
  { expose: true, method: "GET", path: "/dlq" },
  async (): Promise<S4DlqResponse> => {
    await ensureSchema();
    const rows = await db.queryAll<{
      id: string;
      attempts: number;
      last_error: string;
      payload: unknown;
    }>`
      SELECT id, attempts, COALESCE(last_error, '') AS last_error, payload
      FROM queue_jobs
      WHERE status = 'dlq'
      ORDER BY created_at ASC, id ASC
      LIMIT 200
    `;
    return {
      items: rows.map((r) => ({
        messageId: r.id,
        attempts: Number(r.attempts),
        lastError: r.last_error,
        payload: parseJsonField(r.payload),
      })),
    };
  },
);

if (process.env.WAVE1_RUNTIME === "1" && isMainThread) {
  workerLoopActive = true;
  void pumpWorker();
  wakeTimer = setInterval(() => {
    void pumpWorker();
  }, 50);
  wakeTimer.unref();

  const stop = () => {
    workerStopped = true;
    if (wakeTimer) {
      clearInterval(wakeTimer);
      wakeTimer = null;
    }
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
