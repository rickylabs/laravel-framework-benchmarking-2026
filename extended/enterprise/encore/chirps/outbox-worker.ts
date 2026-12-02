import { withConsumerSpan } from "../shared/telemetry.js";
import { db } from "./db.js";

interface ClaimedOutboxRow {
  id: number | bigint | string;
  chirp_id: number | bigint | string;
  event_type: string;
  payload: OutboxPayload | string;
  attempts: number;
  trace_id: string;
}

export interface OutboxPayload {
  chirpId?: number;
  poisonJob?: boolean;
  traceId?: string;
  traceparent?: string;
  text?: string;
  authorId?: number;
}

const workerId = process.env.REPLICA_ID || `chirps-worker-${process.pid}`;
let running = false;
let stopRequested = false;
let activeLoopPromise: Promise<void> | null = null;
let wakeTimer: NodeJS.Timeout | null = null;
let wakeResolver: (() => void) | null = null;

function parsePayload(raw: OutboxPayload | string): OutboxPayload {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as OutboxPayload;
    } catch {
      return {};
    }
  }
  return raw ?? {};
}

export function wakeOutboxWorker(): void {
  if (wakeResolver) {
    const resolve = wakeResolver;
    wakeResolver = null;
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    resolve();
  }
}

function waitOrWake(ms: number): Promise<void> {
  if (stopRequested) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    wakeResolver = resolve;
    wakeTimer = setTimeout(() => {
      wakeResolver = null;
      wakeTimer = null;
      resolve();
    }, ms);
    wakeTimer.unref();
  });
}

async function processJob(row: ClaimedOutboxRow): Promise<void> {
  const outboxId = Number(row.id);
  const chirpId = Number(row.chirp_id);
  const payload = parsePayload(row.payload);
  const nextAttempts = Number(row.attempts) + 1;
  const traceparent = payload.traceparent;

  await withConsumerSpan(
    `outbox.process ${row.event_type}`,
    traceparent,
    {
      "messaging.system": "postgres-outbox",
      "messaging.destination.name": "outbox_events",
      "chirp.id": chirpId,
      "outbox.event_id": outboxId,
      "outbox.attempt": nextAttempts,
      "worker.id": workerId,
    },
    async (spanTraceId) => {
      const effectiveTraceId = row.trace_id || payload.traceId || spanTraceId;

      if (payload.poisonJob === true) {
        const errMsg = `Intentional poisonJob failure on attempt ${nextAttempts}`;
        await using tx = await db.begin();
        if (nextAttempts >= 3) {
          await tx.exec`
            UPDATE outbox_events
            SET status = 'dead_letter',
                attempts = ${nextAttempts},
                last_error = ${errMsg},
                locked_until = NULL,
                updated_at = NOW()
            WHERE id = ${outboxId}
          `;
          await tx.exec`
            INSERT INTO dead_letter_jobs (outbox_event_id, chirp_id, attempts, last_error, payload, status)
            VALUES (${outboxId}, ${chirpId}, ${nextAttempts}, ${errMsg}, ${JSON.stringify(payload)}::jsonb, 'dead_letter')
            ON CONFLICT (outbox_event_id) DO NOTHING
          `;
        } else {
          await tx.exec`
            UPDATE outbox_events
            SET status = 'pending',
                attempts = ${nextAttempts},
                last_error = ${errMsg},
                locked_until = NULL,
                available_at = NOW() + INTERVAL '40 milliseconds',
                updated_at = NOW()
            WHERE id = ${outboxId}
          `;
        }
        await tx.commit();
        throw new Error(errMsg);
      }

      await using tx = await db.begin();
      await tx.exec`
        INSERT INTO audit_log (chirp_id, status, trace_id, attempts)
        VALUES (${chirpId}, 'processed', ${effectiveTraceId}, ${nextAttempts})
        ON CONFLICT (chirp_id) DO NOTHING
      `;
      await tx.exec`
        UPDATE outbox_events
        SET status = 'processed',
            attempts = ${nextAttempts},
            locked_until = NULL,
            updated_at = NOW()
        WHERE id = ${outboxId}
      `;
      await tx.commit();
    },
  );
}

async function claimAndProcessBatch(): Promise<number> {
  const claimed = await db.queryAll<ClaimedOutboxRow>`
    WITH next_jobs AS (
      SELECT id
      FROM outbox_events
      WHERE (status = 'pending' AND available_at <= NOW())
         OR (status = 'processing' AND locked_until <= NOW())
      ORDER BY id ASC
      LIMIT 20
      FOR UPDATE SKIP LOCKED
    )
    UPDATE outbox_events o
    SET status = 'processing',
        locked_by = ${workerId},
        locked_until = NOW() + INTERVAL '1500 milliseconds',
        updated_at = NOW()
    FROM next_jobs
    WHERE o.id = next_jobs.id
    RETURNING o.id, o.chirp_id, o.event_type, o.payload, o.attempts, o.trace_id
  `;

  for (const row of claimed) {
    if (stopRequested) {
      break;
    }
    try {
      await processJob(row);
    } catch {
      // Poison errors or transient processing errors are handled/recorded in DB.
    }
  }

  return claimed.length;
}

export function startOutboxWorker(): void {
  if (running) {
    return;
  }
  running = true;
  stopRequested = false;

  activeLoopPromise = (async () => {
    while (!stopRequested) {
      let processed = 0;
      try {
        processed = await claimAndProcessBatch();
      } catch {
        // DB transient failure; pause briefly before retry.
      }
      if (stopRequested) {
        break;
      }
      if (processed === 0) {
        await waitOrWake(80);
      }
    }
  })();
}

export async function stopOutboxWorker(): Promise<void> {
  stopRequested = true;
  wakeOutboxWorker();
  if (activeLoopPromise) {
    await Promise.race([
      activeLoopPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);
    activeLoopPromise = null;
  }
  running = false;
}
