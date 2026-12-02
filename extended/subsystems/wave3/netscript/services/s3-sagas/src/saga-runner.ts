import { delay } from '@std/async';
import { createDurableSagaRuntime } from '@netscript/plugin-sagas/runtime';
import { Pool } from 'pg';
import chirpPublishSaga from '../../../sagas/chirp-publish-saga.ts';
import { createPgPrismaSagaClient, ensureS3PostgresSchema } from './pg-store.ts';

export interface SagaRecord {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly status: 'running' | 'completed' | 'compensated' | 'failed';
  readonly failStep3: boolean;
  readonly delayMs: number;
  readonly stepsCompleted: readonly string[];
  readonly compensatedSteps: readonly string[];
  readonly attempts: number;
}

export interface SagaStatsSnapshot {
  readonly completedSagas: number;
  readonly compensatedSagas: number;
  readonly runningSagas: number;
  readonly reservedQuota: number;
  readonly activeChirps: number;
  readonly auditRecords: number;
  readonly leakedQuota: number;
}

interface DomainPersistence {
  createOrGetInitial(input: {
    chirpId: string;
    failStep3: boolean;
    delayMs: number;
  }): Promise<{ readonly record: SagaRecord; readonly created: boolean }>;
  getSaga(sagaId: string): Promise<SagaRecord | null>;
  listIncomplete(): Promise<SagaRecord[]>;
  incrementAttempt(sagaId: string): Promise<SagaRecord | null>;
  markStep1ReserveQuota(sagaId: string, chirpId: string): Promise<SagaRecord | null>;
  markStep2PersistChirp(sagaId: string, chirpId: string): Promise<SagaRecord | null>;
  markStep3Complete(sagaId: string, chirpId: string): Promise<SagaRecord | null>;
  markCompensated(sagaId: string, chirpId: string): Promise<SagaRecord | null>;
  stats(): Promise<SagaStatsSnapshot>;
  close(): Promise<void>;
}

function createKvPersistence(kvPath: string): Promise<DomainPersistence> {
  return Deno.openKv(kvPath).then((kv) => ({
    async createOrGetInitial({ chirpId, failStep3, delayMs }) {
      const existingMap = await kv.get<string>(['s3', 'by_chirp', chirpId]);
      if (existingMap.value) {
        const rec = await kv.get<SagaRecord>(['s3', 'saga', existingMap.value]);
        if (rec.value) return { record: rec.value, created: false };
      }
      const sagaId = `saga-${chirpId}`;
      const record: SagaRecord = {
        sagaId,
        chirpId,
        status: 'running',
        failStep3,
        delayMs,
        stepsCompleted: [],
        compensatedSteps: [],
        attempts: 1,
      };
      const commit = await kv.atomic()
        .check({ key: ['s3', 'by_chirp', chirpId], versionstamp: null })
        .set(['s3', 'by_chirp', chirpId], sagaId)
        .set(['s3', 'saga', sagaId], record)
        .commit();
      if (!commit.ok) {
        const again = await kv.get<string>(['s3', 'by_chirp', chirpId]);
        if (again.value) {
          const rec = await kv.get<SagaRecord>(['s3', 'saga', again.value]);
          if (rec.value) return { record: rec.value, created: false };
        }
      }
      return { record, created: true };
    },
    async getSaga(sagaId) {
      const res = await kv.get<SagaRecord>(['s3', 'saga', sagaId]);
      return res.value;
    },
    async listIncomplete() {
      const out: SagaRecord[] = [];
      for await (const entry of kv.list<SagaRecord>({ prefix: ['s3', 'saga'] })) {
        if (entry.value.status === 'running') {
          out.push(entry.value);
        }
      }
      return out;
    },
    async incrementAttempt(sagaId) {
      const entry = await kv.get<SagaRecord>(['s3', 'saga', sagaId]);
      if (!entry.value) return null;
      const updated: SagaRecord = { ...entry.value, attempts: entry.value.attempts + 1 };
      await kv.set(['s3', 'saga', sagaId], updated);
      return updated;
    },
    async markStep1ReserveQuota(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(['s3', 'saga', sagaId]);
      if (!entry.value) return null;
      const steps = entry.value.stepsCompleted.includes('reserve_quota')
        ? entry.value.stepsCompleted
        : [...entry.value.stepsCompleted, 'reserve_quota'];
      const updated: SagaRecord = { ...entry.value, stepsCompleted: steps };
      await kv.atomic()
        .set(['s3', 'quota', chirpId], 'reserved')
        .set(['s3', 'saga', sagaId], updated)
        .commit();
      return updated;
    },
    async markStep2PersistChirp(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(['s3', 'saga', sagaId]);
      if (!entry.value) return null;
      const steps = entry.value.stepsCompleted.includes('persist_chirp')
        ? entry.value.stepsCompleted
        : [...entry.value.stepsCompleted, 'persist_chirp'];
      const updated: SagaRecord = { ...entry.value, stepsCompleted: steps };
      await kv.atomic()
        .set(['s3', 'chirp', chirpId], true)
        .set(['s3', 'saga', sagaId], updated)
        .commit();
      return updated;
    },
    async markStep3Complete(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(['s3', 'saga', sagaId]);
      if (!entry.value) return null;
      const steps = entry.value.stepsCompleted.includes('notify_audit')
        ? entry.value.stepsCompleted
        : [...entry.value.stepsCompleted, 'notify_audit'];
      const updated: SagaRecord = { ...entry.value, status: 'completed', stepsCompleted: steps };
      await kv.atomic()
        .set(['s3', 'audit', chirpId], true)
        .delete(['s3', 'quota', chirpId])
        .set(['s3', 'saga', sagaId], updated)
        .commit();
      return updated;
    },
    async markCompensated(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(['s3', 'saga', sagaId]);
      if (!entry.value) return null;
      const updated: SagaRecord = {
        ...entry.value,
        status: 'compensated',
        compensatedSteps: ['release_chirp', 'release_quota'],
      };
      await kv.atomic()
        .delete(['s3', 'chirp', chirpId])
        .delete(['s3', 'quota', chirpId])
        .delete(['s3', 'audit', chirpId])
        .set(['s3', 'saga', sagaId], updated)
        .commit();
      return updated;
    },
    async stats() {
      let completedSagas = 0;
      let compensatedSagas = 0;
      let runningSagas = 0;
      const runningIds = new Set<string>();
      for await (const entry of kv.list<SagaRecord>({ prefix: ['s3', 'saga'] })) {
        if (entry.value.status === 'completed') completedSagas += 1;
        else if (entry.value.status === 'compensated') compensatedSagas += 1;
        else if (entry.value.status === 'running') {
          runningSagas += 1;
          runningIds.add(entry.value.chirpId);
        }
      }
      let reservedQuota = 0;
      let leakedQuota = 0;
      for await (const entry of kv.list<string>({ prefix: ['s3', 'quota'] })) {
        reservedQuota += 1;
        const chirpId = String(entry.key[2]);
        if (!runningIds.has(chirpId)) leakedQuota += 1;
      }
      let activeChirps = 0;
      for await (const _ of kv.list({ prefix: ['s3', 'chirp'] })) activeChirps += 1;
      let auditRecords = 0;
      for await (const _ of kv.list({ prefix: ['s3', 'audit'] })) auditRecords += 1;
      return {
        completedSagas,
        compensatedSagas,
        runningSagas,
        reservedQuota,
        activeChirps,
        auditRecords,
        leakedQuota,
      };
    },
    close() {
      kv.close();
      return Promise.resolve();
    },
  }));
}

function rowToSagaRecord(row: Record<string, unknown>): SagaRecord {
  return {
    sagaId: String(row.saga_id),
    chirpId: String(row.chirp_id),
    status: String(row.status) as SagaRecord['status'],
    failStep3: Boolean(row.fail_step3),
    delayMs: Number(row.delay_ms),
    stepsCompleted: Array.isArray(row.steps_completed) ? row.steps_completed.map(String) : [],
    compensatedSteps: Array.isArray(row.compensated_steps) ? row.compensated_steps.map(String) : [],
    attempts: Number(row.attempts),
  };
}

function createPgPersistence(pool: Pool): DomainPersistence {
  return {
    async createOrGetInitial({ chirpId, failStep3, delayMs }) {
      const sagaId = `saga-${chirpId}`;
      const inserted = await pool.query(
        `INSERT INTO s3_sagas (saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts)
         VALUES ($1, $2, 'running', $3, $4, '[]'::jsonb, '[]'::jsonb, 1)
         ON CONFLICT (chirp_id) DO NOTHING
         RETURNING *`,
        [sagaId, chirpId, failStep3, delayMs],
      );
      if (inserted.rows[0]) {
        return { record: rowToSagaRecord(inserted.rows[0]), created: true };
      }
      const existing = await pool.query('SELECT * FROM s3_sagas WHERE chirp_id = $1', [chirpId]);
      return { record: rowToSagaRecord(existing.rows[0]), created: false };
    },
    async getSaga(sagaId) {
      const res = await pool.query('SELECT * FROM s3_sagas WHERE saga_id = $1', [sagaId]);
      return res.rows[0] ? rowToSagaRecord(res.rows[0]) : null;
    },
    async listIncomplete() {
      const res = await pool.query("SELECT * FROM s3_sagas WHERE status = 'running'");
      return res.rows.map(rowToSagaRecord);
    },
    async incrementAttempt(sagaId) {
      const res = await pool.query(
        'UPDATE s3_sagas SET attempts = attempts + 1, updated_at = NOW() WHERE saga_id = $1 RETURNING *',
        [sagaId],
      );
      return res.rows[0] ? rowToSagaRecord(res.rows[0]) : null;
    },
    async markStep1ReserveQuota(sagaId, chirpId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "INSERT INTO s3_quota_reservations (chirp_id, status) VALUES ($1, 'reserved') ON CONFLICT (chirp_id) DO NOTHING",
          [chirpId],
        );
        const cur = await client.query('SELECT * FROM s3_sagas WHERE saga_id = $1 FOR UPDATE', [
          sagaId,
        ]);
        if (!cur.rows[0]) {
          await client.query('COMMIT');
          return null;
        }
        const rec = rowToSagaRecord(cur.rows[0]);
        const steps = rec.stepsCompleted.includes('reserve_quota')
          ? rec.stepsCompleted
          : [...rec.stepsCompleted, 'reserve_quota'];
        const upd = await client.query(
          'UPDATE s3_sagas SET steps_completed = $2::jsonb, updated_at = NOW() WHERE saga_id = $1 RETURNING *',
          [sagaId, JSON.stringify(steps)],
        );
        await client.query('COMMIT');
        return rowToSagaRecord(upd.rows[0]);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async markStep2PersistChirp(sagaId, chirpId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO s3_chirps (chirp_id) VALUES ($1) ON CONFLICT (chirp_id) DO NOTHING',
          [chirpId],
        );
        const cur = await client.query('SELECT * FROM s3_sagas WHERE saga_id = $1 FOR UPDATE', [
          sagaId,
        ]);
        if (!cur.rows[0]) {
          await client.query('COMMIT');
          return null;
        }
        const rec = rowToSagaRecord(cur.rows[0]);
        const steps = rec.stepsCompleted.includes('persist_chirp')
          ? rec.stepsCompleted
          : [...rec.stepsCompleted, 'persist_chirp'];
        const upd = await client.query(
          'UPDATE s3_sagas SET steps_completed = $2::jsonb, updated_at = NOW() WHERE saga_id = $1 RETURNING *',
          [sagaId, JSON.stringify(steps)],
        );
        await client.query('COMMIT');
        return rowToSagaRecord(upd.rows[0]);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async markStep3Complete(sagaId, chirpId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO s3_audits (chirp_id) VALUES ($1) ON CONFLICT (chirp_id) DO NOTHING',
          [chirpId],
        );
        await client.query('DELETE FROM s3_quota_reservations WHERE chirp_id = $1', [chirpId]);
        const cur = await client.query('SELECT * FROM s3_sagas WHERE saga_id = $1 FOR UPDATE', [
          sagaId,
        ]);
        if (!cur.rows[0]) {
          await client.query('COMMIT');
          return null;
        }
        const rec = rowToSagaRecord(cur.rows[0]);
        const steps = rec.stepsCompleted.includes('notify_audit')
          ? rec.stepsCompleted
          : [...rec.stepsCompleted, 'notify_audit'];
        const upd = await client.query(
          "UPDATE s3_sagas SET status = 'completed', steps_completed = $2::jsonb, updated_at = NOW() WHERE saga_id = $1 RETURNING *",
          [sagaId, JSON.stringify(steps)],
        );
        await client.query('COMMIT');
        return rowToSagaRecord(upd.rows[0]);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async markCompensated(sagaId, chirpId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM s3_chirps WHERE chirp_id = $1', [chirpId]);
        await client.query('DELETE FROM s3_quota_reservations WHERE chirp_id = $1', [chirpId]);
        await client.query('DELETE FROM s3_audits WHERE chirp_id = $1', [chirpId]);
        const upd = await client.query(
          "UPDATE s3_sagas SET status = 'compensated', compensated_steps = $2::jsonb, updated_at = NOW() WHERE saga_id = $1 RETURNING *",
          [sagaId, JSON.stringify(['release_chirp', 'release_quota'])],
        );
        await client.query('COMMIT');
        return upd.rows[0] ? rowToSagaRecord(upd.rows[0]) : null;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async stats() {
      const res = await pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM s3_sagas WHERE status = 'completed') AS completed_sagas,
          (SELECT COUNT(*)::int FROM s3_sagas WHERE status = 'compensated') AS compensated_sagas,
          (SELECT COUNT(*)::int FROM s3_sagas WHERE status = 'running') AS running_sagas,
          (SELECT COUNT(*)::int FROM s3_quota_reservations) AS reserved_quota,
          (SELECT COUNT(*)::int FROM s3_chirps) AS active_chirps,
          (SELECT COUNT(*)::int FROM s3_audits) AS audit_records,
          (SELECT COUNT(*)::int FROM s3_quota_reservations q LEFT JOIN s3_sagas s ON s.chirp_id = q.chirp_id WHERE s.status IS NULL OR s.status <> 'running') AS leaked_quota
      `);
      const row = res.rows[0] ?? {};
      return {
        completedSagas: Number(row.completed_sagas ?? 0),
        compensatedSagas: Number(row.compensated_sagas ?? 0),
        runningSagas: Number(row.running_sagas ?? 0),
        reservedQuota: Number(row.reserved_quota ?? 0),
        activeChirps: Number(row.active_chirps ?? 0),
        auditRecords: Number(row.audit_records ?? 0),
        leakedQuota: Number(row.leaked_quota ?? 0),
      };
    },
    async close() {
      await pool.end();
    },
  };
}

export async function createS3Orchestrator(options: {
  readonly backend: 'kv' | 'postgres';
  readonly kvPath: string;
  readonly databaseUrl?: string;
}) {
  let persistence: DomainPersistence;
  let pgPool: Pool | undefined;
  let sagaRuntime: Awaited<ReturnType<typeof createDurableSagaRuntime>>;

  if (options.backend === 'postgres') {
    if (!options.databaseUrl) {
      throw new Error('DATABASE_URL is required when SAGA_BACKEND=postgres');
    }
    pgPool = new Pool({ connectionString: options.databaseUrl, max: 20 });
    await ensureS3PostgresSchema(pgPool);
    persistence = createPgPersistence(pgPool);
    const prismaLike = createPgPrismaSagaClient(pgPool);
    sagaRuntime = await createDurableSagaRuntime({ backend: 'prisma', prisma: prismaLike });
  } else {
    const slash = options.kvPath.lastIndexOf('/');
    if (slash > 0) {
      await Deno.mkdir(options.kvPath.slice(0, slash), { recursive: true });
    }
    Deno.env.set('DENO_KV_PATH', options.kvPath);
    persistence = await createKvPersistence(options.kvPath);
    sagaRuntime = await createDurableSagaRuntime({ backend: 'kv' });
  }

  await sagaRuntime.runtime.register([chirpPublishSaga]);
  await sagaRuntime.runtime.start();

  const inFlight = new Set<string>();

  async function executeWorkflow(initial: SagaRecord, applyDelay: boolean): Promise<SagaRecord> {
    if (inFlight.has(initial.sagaId)) {
      return (await persistence.getSaga(initial.sagaId)) ?? initial;
    }
    inFlight.add(initial.sagaId);
    try {
      let current = initial;
      const basePayload = {
        sagaId: current.sagaId,
        chirpId: current.chirpId,
        failStep3: current.failStep3,
        attempts: current.attempts,
      };
      if (!current.stepsCompleted.includes('reserve_quota')) {
        current = (await persistence.markStep1ReserveQuota(current.sagaId, current.chirpId)) ??
          current;
        await sagaRuntime.runtime.publish({ type: 'QuotaReserved', payload: basePayload });
      }
      if (applyDelay && current.delayMs > 0) {
        await delay(current.delayMs);
      }
      if (!current.stepsCompleted.includes('persist_chirp')) {
        current = (await persistence.markStep2PersistChirp(current.sagaId, current.chirpId)) ??
          current;
        await sagaRuntime.runtime.publish({ type: 'ChirpPersisted', payload: basePayload });
      }
      if (current.failStep3) {
        current = (await persistence.markCompensated(current.sagaId, current.chirpId)) ?? current;
        await sagaRuntime.runtime.publish({ type: 'AuditFailed', payload: basePayload });
      } else {
        current = (await persistence.markStep3Complete(current.sagaId, current.chirpId)) ?? current;
        await sagaRuntime.runtime.publish({ type: 'AuditNotified', payload: basePayload });
      }
      return current;
    } finally {
      inFlight.delete(initial.sagaId);
    }
  }

  async function resumeIncomplete(): Promise<void> {
    const pending = await persistence.listIncomplete();
    await Promise.all(pending.map(async (rec) => {
      const bumped = (await persistence.incrementAttempt(rec.sagaId)) ?? rec;
      await executeWorkflow(bumped, false);
    }));
  }

  return {
    async publish(
      input: { chirpId: string; failStep3: boolean; delayMs: number; asyncMode: boolean },
    ) {
      const { record, created } = await persistence.createOrGetInitial({
        chirpId: input.chirpId,
        failStep3: input.failStep3,
        delayMs: input.delayMs,
      });
      if (!created) {
        return { record, statusCode: (record.status === 'running' ? 202 : 200) as 200 | 202 };
      }

      await sagaRuntime.runtime.publish({
        type: 'SagaStarted',
        payload: {
          sagaId: record.sagaId,
          chirpId: record.chirpId,
          failStep3: record.failStep3,
          attempts: record.attempts,
        },
      });

      if (input.asyncMode || input.delayMs > 0) {
        void executeWorkflow(record, true);
        return { record, statusCode: 202 as const };
      }

      const finalRecord = await executeWorkflow(record, false);
      return { record: finalRecord, statusCode: 200 as const };
    },
    getSaga(id: string) {
      return persistence.getSaga(id);
    },
    stats() {
      return persistence.stats();
    },
    resumeIncomplete,
    async shutdown() {
      await sagaRuntime.runtime.stop('shutdown');
      await sagaRuntime.dispose();
      await persistence.close();
    },
  };
}
