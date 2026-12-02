import { randomUUID } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { api, APIError } from "encore.dev/api";
import { currentRequest } from "encore.dev";
import { db } from "./db.js";
import {
  executeSagaSync,
  getTemporalClient,
  startSagaAsync,
  startTemporalWorker,
  stopTemporalWorker,
} from "./temporal/worker.js";

function setResponseStatus(status: number): void {
  const req = currentRequest();
  if (req?.type === "api-call" && req.middlewareData) {
    req.middlewareData.status = status;
  }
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

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const publishSaga = api(
  { expose: true, method: "POST", path: "/sagas/publish" },
  async (params: {
    chirpId?: string;
    failStep3?: boolean;
    delayMs?: number;
    async?: boolean;
  }): Promise<{ sagaId: string; chirpId: string; status: string }> => {
    const chirpId =
      typeof params.chirpId === "string" && params.chirpId.trim().length > 0
        ? params.chirpId.trim()
        : randomUUID();
    const failStep3 = Boolean(params.failStep3);
    const rawDelay = Number(params.delayMs ?? 0);
    const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.trunc(rawDelay) : 0;
    const isAsync = Boolean(params.async) || delayMs > 0;

    const existing = await db.queryRow<{ saga_id: string; status: string }>`
      SELECT saga_id, status FROM saga_runs WHERE chirp_id = ${chirpId} LIMIT 1
    `;
    if (existing) {
      if (existing.status === "running") setResponseStatus(202);
      return { sagaId: existing.saga_id, chirpId, status: existing.status };
    }

    const sagaId = randomUUID();
    const inserted = await db.queryRow<{ saga_id: string; status: string }>`
      INSERT INTO saga_runs (saga_id, chirp_id, status, fail_step3, delay_ms)
      VALUES (${sagaId}, ${chirpId}, 'running', ${failStep3}, ${delayMs})
      ON CONFLICT (chirp_id) DO NOTHING
      RETURNING saga_id, status
    `;
    if (!inserted) {
      const dup = await db.queryRow<{ saga_id: string; status: string }>`
        SELECT saga_id, status FROM saga_runs WHERE chirp_id = ${chirpId} LIMIT 1
      `;
      const row = dup ?? { saga_id: sagaId, status: "running" };
      if (row.status === "running") setResponseStatus(202);
      return { sagaId: row.saga_id, chirpId, status: row.status };
    }

    if (isAsync) {
      await startSagaAsync({ sagaId, chirpId, failStep3, delayMs });
      setResponseStatus(202);
      return { sagaId, chirpId, status: "running" };
    }

    const res = await executeSagaSync({ sagaId, chirpId, failStep3, delayMs });
    return { sagaId: res.sagaId, chirpId: res.chirpId, status: res.status };
  },
);

export const getSaga = api(
  { expose: true, method: "GET", path: "/sagas/:id" },
  async ({
    id,
  }: {
    id: string;
  }): Promise<{
    sagaId: string;
    chirpId: string;
    status: string;
    stepsCompleted: string[];
    compensatedSteps: string[];
    attempts: number;
  }> => {
    const row = await db.queryRow<{
      saga_id: string;
      chirp_id: string;
      status: string;
      steps_completed: unknown;
      compensated_steps: unknown;
      attempts: number;
    }>`
      SELECT saga_id, chirp_id, status, steps_completed, compensated_steps, attempts
      FROM saga_runs
      WHERE saga_id = ${id}
      LIMIT 1
    `;
    if (!row) {
      throw APIError.notFound("Saga not found");
    }
    return {
      sagaId: row.saga_id,
      chirpId: row.chirp_id,
      status: row.status,
      stepsCompleted: parseStringArray(row.steps_completed),
      compensatedSteps: parseStringArray(row.compensated_steps),
      attempts: Number(row.attempts),
    };
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<{
    completedSagas: number;
    compensatedSagas: number;
    runningSagas: number;
    reservedQuota: number;
    activeChirps: number;
    auditRecords: number;
    leakedQuota: number;
  }> => {
    const r = await db.queryRow<{
      completed: number;
      compensated: number;
      running: number;
      reserved: number;
      active_chirps: number;
      audits: number;
    }>`
      SELECT
        (SELECT COUNT(*)::int FROM saga_runs WHERE status = 'completed') AS completed,
        (SELECT COUNT(*)::int FROM saga_runs WHERE status = 'compensated') AS compensated,
        (SELECT COUNT(*)::int FROM saga_runs WHERE status = 'running') AS running,
        (SELECT COUNT(*)::int FROM saga_quota_reservations WHERE status = 'reserved') AS reserved,
        (SELECT COUNT(*)::int FROM saga_chirps WHERE active = TRUE) AS active_chirps,
        (SELECT COUNT(*)::int FROM saga_audits) AS audits
    `;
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
  },
);

if (process.env.WAVE3_RUNTIME === "1" && isMainThread) {
  void getTemporalClient().catch(() => {});
  startTemporalWorker();
  const stop = () => {
    void stopTemporalWorker();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
