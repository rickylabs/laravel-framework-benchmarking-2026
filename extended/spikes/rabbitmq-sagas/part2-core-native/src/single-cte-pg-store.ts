import { Pool } from 'pg';
import type {
  SagaCorrelationKey,
  SagaId,
  SagaInstanceId,
  SagaState,
  SagaStateEnvelope,
  SagaTransitionRecord,
} from '@netscript/plugin-sagas-core/domain';
import type {
  SagaCorrelationIndexEntry,
  SagaStoreWriteOptions,
  SagaTransitionCommitPort,
  SagaTransitionCommitRequest,
  SagaTransitionCommitResult,
  SagaTransitionStore,
} from '@netscript/plugin-sagas-core/ports';
import type { OutboxStatsSnapshot, SagaRecord, SagaStatsSnapshot } from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS saga_runtime_state (
  instance_id VARCHAR(200) PRIMARY KEY,
  saga_id VARCHAR(100) NOT NULL,
  version INT NOT NULL,
  envelope JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS saga_runtime_transition (
  instance_id VARCHAR(200) NOT NULL,
  version INT NOT NULL,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (instance_id, version)
);
CREATE TABLE IF NOT EXISTS saga_runtime_correlation (
  id UUID PRIMARY KEY,
  saga_id VARCHAR(100) NOT NULL,
  correlation_key VARCHAR(200) NOT NULL,
  instance_id VARCHAR(200) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (saga_id, correlation_key)
);
CREATE TABLE IF NOT EXISTS saga_runtime_command_applied_key (
  instance_id VARCHAR(200) NOT NULL,
  key_hash VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (instance_id, key_hash)
);
CREATE TABLE IF NOT EXISTS saga_effect_outbox (
  outbox_id TEXT PRIMARY KEY,
  instance_id VARCHAR(200) NOT NULL,
  topic TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_saga_effect_outbox_pending
  ON saga_effect_outbox (next_attempt_at, created_at)
  WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS s3_sagas (
  saga_id TEXT PRIMARY KEY,
  chirp_id TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL,
  fail_step3 BOOLEAN NOT NULL DEFAULT FALSE,
  delay_ms INT NOT NULL DEFAULT 0,
  steps_completed JSONB NOT NULL DEFAULT '[]'::jsonb,
  compensated_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempts INT NOT NULL DEFAULT 1,
  worker_replicas JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS s3_quota_reservations (
  chirp_id TEXT PRIMARY KEY,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS s3_chirps (
  chirp_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS s3_audits (
  chirp_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export interface OutboxDueRow {
  readonly outboxId: string;
  readonly instanceId: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
}

export interface StepCteResult {
  readonly applied: boolean;
  readonly record: SagaRecord | null;
}

function parseJsonStringArray(raw: unknown): readonly string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function rowToSagaRecord(row: Record<string, unknown>): SagaRecord {
  return {
    sagaId: String(row.saga_id),
    chirpId: String(row.chirp_id),
    status: String(row.status) as SagaRecord['status'],
    failStep3: Boolean(row.fail_step3),
    delayMs: Number(row.delay_ms ?? 0),
    stepsCompleted: parseJsonStringArray(row.steps_completed),
    compensatedSteps: parseJsonStringArray(row.compensated_steps),
    attempts: Number(row.attempts ?? 1),
    workerReplicasSeen: parseJsonStringArray(row.worker_replicas),
  };
}

function appendUnique(items: readonly string[], item: string): readonly string[] {
  return items.includes(item) ? items : [...items, item];
}

/**
 * In-house single-CTE PostgreSQL Saga Store (+ #2543 transactional outbox) implementing
 * `SagaTransitionStore` with zero `@saga-bus/*` dependencies and 1-roundtrip atomic step CTEs.
 */
export class SingleCtePgSagaStore implements SagaTransitionStore {
  readonly id = 'single-cte-pg-saga-store';
  readonly pool: Pool;
  readonly transitionCommitCapabilities = {
    transitionOutbox: 'same_commit',
    optimisticVersion: true,
    replay: 'same_commit',
  } as const satisfies SagaTransitionCommitPort['transitionCommitCapabilities'];

  #recoveredOutboxCount = 0;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  static fromUrl(databaseUrl: string, maxPool = 24): SingleCtePgSagaStore {
    const pool = new Pool({
      connectionString: databaseUrl,
      max: maxPool,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    return new SingleCtePgSagaStore(pool);
  }

  async ensureSchema(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  // ===========================================================================
  // Standard @netscript/plugin-sagas-core SagaTransitionStore (Single-CTE!)
  // ===========================================================================

  async hasAppliedTransition(instanceId: SagaInstanceId, keyHash: string): Promise<boolean> {
    const res = await this.pool.query(
      'SELECT 1 FROM saga_runtime_command_applied_key WHERE instance_id = $1 AND key_hash = $2',
      [instanceId, keyHash],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async load<TState extends SagaState>(
    instanceId: SagaInstanceId,
  ): Promise<SagaStateEnvelope<TState> | undefined> {
    const res = await this.pool.query(
      'SELECT envelope FROM saga_runtime_state WHERE instance_id = $1',
      [instanceId],
    );
    const row = res.rows[0] as { envelope?: SagaStateEnvelope<TState> } | undefined;
    return row?.envelope;
  }

  async save<TState extends SagaState>(
    envelope: SagaStateEnvelope<TState>,
    options?: SagaStoreWriteOptions,
  ): Promise<void> {
    const instanceId = envelope.metadata.instanceId;
    const sagaId = envelope.metadata.sagaId ?? 'unknown';
    const version = envelope.metadata.version;
    const expected = options?.expectedVersion;
    if (expected !== undefined) {
      if (expected === 0) {
        const res = await this.pool.query(
          `INSERT INTO saga_runtime_state (instance_id, saga_id, version, envelope)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (instance_id) DO NOTHING`,
          [instanceId, sagaId, version, JSON.stringify(envelope)],
        );
        if ((res.rowCount ?? 0) === 0) {
          throw new Error(`Optimistic version conflict inserting ${instanceId}`);
        }
        return;
      }
      const res = await this.pool.query(
        `UPDATE saga_runtime_state
         SET saga_id = $2, version = $3, envelope = $4::jsonb, updated_at = NOW()
         WHERE instance_id = $1 AND version = $5`,
        [instanceId, sagaId, version, JSON.stringify(envelope), expected],
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new Error(
          `Optimistic version conflict updating ${instanceId} (expected=${expected})`,
        );
      }
      return;
    }

    await this.pool.query(
      `INSERT INTO saga_runtime_state (instance_id, saga_id, version, envelope)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (instance_id) DO UPDATE SET
         saga_id = EXCLUDED.saga_id,
         version = EXCLUDED.version,
         envelope = EXCLUDED.envelope,
         updated_at = NOW()`,
      [instanceId, sagaId, version, JSON.stringify(envelope)],
    );
  }

  async appendTransition<TState extends SagaState>(
    instanceId: SagaInstanceId,
    record: SagaTransitionRecord<TState>,
    _envelope?: SagaStateEnvelope<TState>,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO saga_runtime_transition (instance_id, version, record)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (instance_id, version) DO NOTHING`,
      [instanceId, record.version, JSON.stringify(record)],
    );
  }

  async findByCorrelation(
    sagaId: SagaId,
    correlationKey: SagaCorrelationKey,
  ): Promise<SagaInstanceId | undefined> {
    const res = await this.pool.query(
      `SELECT instance_id AS "instanceId"
       FROM saga_runtime_correlation
       WHERE saga_id = $1 AND correlation_key = $2`,
      [sagaId, correlationKey],
    );
    const row = res.rows[0] as { instanceId?: string } | undefined;
    return row?.instanceId ? (String(row.instanceId) as SagaInstanceId) : undefined;
  }

  async saveCorrelation(
    entry: SagaCorrelationIndexEntry,
    _envelope?: SagaStateEnvelope,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO saga_runtime_correlation (id, saga_id, correlation_key, instance_id)
       VALUES ($1::uuid, $2, $3, $4)
       ON CONFLICT (saga_id, correlation_key) DO UPDATE SET
         instance_id = EXCLUDED.instance_id,
         updated_at = NOW()`,
      [crypto.randomUUID(), entry.sagaId, entry.correlationKey, entry.instanceId],
    );
  }

  async delete(instanceId: SagaInstanceId): Promise<void> {
    await this.pool.query(
      `WITH d1 AS (DELETE FROM saga_runtime_transition WHERE instance_id = $1),
            d2 AS (DELETE FROM saga_runtime_correlation WHERE instance_id = $1),
            d3 AS (DELETE FROM saga_runtime_command_applied_key WHERE instance_id = $1),
            d4 AS (DELETE FROM saga_effect_outbox WHERE instance_id = $1)
       DELETE FROM saga_runtime_state WHERE instance_id = $1`,
      [instanceId],
    );
  }

  /**
   * Single-CTE atomic commit of `(applied_key + saga_runtime_state CAS + correlation + transition + #2543 outbox)`.
   * Executes in 1 PostgreSQL roundtrip without Prisma or `@saga-bus/*`.
   */
  async commitTransition(
    request: SagaTransitionCommitRequest,
    _signal?: AbortSignal,
  ): Promise<SagaTransitionCommitResult> {
    const instanceId = request.envelope.metadata.instanceId;
    const sagaId = request.envelope.metadata.sagaId ?? request.correlation.sagaId;
    const newVersion = request.envelope.metadata.version;
    const expectedVersion = request.expectedVersion;
    const envelopeJson = JSON.stringify(request.envelope);
    const recordJson = JSON.stringify(request.record);
    const correlationKey = request.correlation?.correlationKey ?? null;
    const correlationUuid = crypto.randomUUID();
    const keyHash = request.appliedKeyHash ?? null;

    const nowMs = Date.now();
    const outboxRows = (request.commands ?? []).map((cmd) => ({
      outboxId: cmd.id,
      topic: cmd.topic,
      payload: JSON.parse(cmd.payloadJson),
      delayMs: Math.max(0, cmd.availableAt.getTime() - nowMs),
    }));

    const sql = expectedVersion === 0
      ? `
        WITH key_ok AS (
          INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash)
          SELECT $1::varchar(200), $2::varchar(64)
          WHERE $2::varchar(64) IS NOT NULL
          ON CONFLICT (instance_id, key_hash) DO NOTHING
          RETURNING 1
        ),
        gate AS (
          SELECT 1 WHERE $2::varchar(64) IS NULL OR EXISTS (SELECT 1 FROM key_ok)
        ),
        state_ok AS (
          INSERT INTO saga_runtime_state (instance_id, saga_id, version, envelope)
          SELECT $1::varchar(200), $3::varchar(100), $4::int, $5::jsonb
          FROM gate
          ON CONFLICT (instance_id) DO NOTHING
          RETURNING version
        ),
        corr_ok AS (
          INSERT INTO saga_runtime_correlation (id, saga_id, correlation_key, instance_id)
          SELECT $6::uuid, $3::varchar(100), $7::varchar(200), $1::varchar(200)
          FROM state_ok
          WHERE $7::varchar(200) IS NOT NULL
          ON CONFLICT (saga_id, correlation_key) DO UPDATE SET
            instance_id = EXCLUDED.instance_id,
            updated_at = NOW()
        ),
        trans_ok AS (
          INSERT INTO saga_runtime_transition (instance_id, version, record)
          SELECT $1::varchar(200), $4::int, $8::jsonb
          FROM state_ok
          ON CONFLICT (instance_id, version) DO NOTHING
        ),
        outbox_ok AS (
          INSERT INTO saga_effect_outbox (outbox_id, instance_id, topic, payload, status, next_attempt_at)
          SELECT
            item->>'outboxId',
            $1::varchar(200),
            item->>'topic',
            item->'payload',
            'pending',
            NOW() + (((COALESCE((item->>'delayMs')::int, 0)) + 1500) * interval '1 millisecond')
          FROM state_ok
          CROSS JOIN LATERAL jsonb_array_elements($9::jsonb) AS item
          ON CONFLICT (outbox_id) DO NOTHING
        )
        SELECT
          EXISTS(SELECT 1 FROM gate) AS gate_ok,
          EXISTS(SELECT 1 FROM state_ok) AS committed
      `
      : `
        WITH key_ok AS (
          INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash)
          SELECT $1::varchar(200), $2::varchar(64)
          WHERE $2::varchar(64) IS NOT NULL
          ON CONFLICT (instance_id, key_hash) DO NOTHING
          RETURNING 1
        ),
        gate AS (
          SELECT 1 WHERE $2::varchar(64) IS NULL OR EXISTS (SELECT 1 FROM key_ok)
        ),
        state_ok AS (
          UPDATE saga_runtime_state
          SET saga_id = $3::varchar(100), version = $4::int, envelope = $5::jsonb, updated_at = NOW()
          WHERE instance_id = $1::varchar(200) AND version = $10::int AND EXISTS (SELECT 1 FROM gate)
          RETURNING version
        ),
        corr_ok AS (
          INSERT INTO saga_runtime_correlation (id, saga_id, correlation_key, instance_id)
          SELECT $6::uuid, $3::varchar(100), $7::varchar(200), $1::varchar(200)
          FROM state_ok
          WHERE $7::varchar(200) IS NOT NULL
          ON CONFLICT (saga_id, correlation_key) DO UPDATE SET
            instance_id = EXCLUDED.instance_id,
            updated_at = NOW()
        ),
        trans_ok AS (
          INSERT INTO saga_runtime_transition (instance_id, version, record)
          SELECT $1::varchar(200), $4::int, $8::jsonb
          FROM state_ok
          ON CONFLICT (instance_id, version) DO NOTHING
        ),
        outbox_ok AS (
          INSERT INTO saga_effect_outbox (outbox_id, instance_id, topic, payload, status, next_attempt_at)
          SELECT
            item->>'outboxId',
            $1::varchar(200),
            item->>'topic',
            item->'payload',
            'pending',
            NOW() + (((COALESCE((item->>'delayMs')::int, 0)) + 1500) * interval '1 millisecond')
          FROM state_ok
          CROSS JOIN LATERAL jsonb_array_elements($9::jsonb) AS item
          ON CONFLICT (outbox_id) DO NOTHING
        )
        SELECT
          EXISTS(SELECT 1 FROM gate) AS gate_ok,
          EXISTS(SELECT 1 FROM state_ok) AS committed
      `;

    const params: unknown[] = [
      instanceId,
      keyHash,
      sagaId,
      newVersion,
      envelopeJson,
      correlationUuid,
      correlationKey,
      recordJson,
      JSON.stringify(outboxRows),
    ];
    if (expectedVersion !== 0) {
      params.push(expectedVersion);
    }

    const res = await this.pool.query(sql, params);
    const row = res.rows[0] as { gate_ok?: boolean; committed?: boolean } | undefined;
    if (!row?.gate_ok) {
      return { committed: false };
    }
    if (!row?.committed) {
      throw new Error(
        `Optimistic concurrency conflict committing ${instanceId} expected=${expectedVersion}`,
      );
    }
    return { committed: true };
  }

  // ===========================================================================
  // Track S3 Single-CTE Domain + Runtime + #2543 Outbox Atomic Operations
  // ===========================================================================

  /**
   * Initialize S3 saga + initial runtime snapshot + correlation + transition + #2543 outbox row
   * for step 1 in ONE PostgreSQL CTE roundtrip.
   */
  async initChirpSagaCte(input: {
    chirpId: string;
    failStep3: boolean;
    delayMs: number;
    step1OutboxId: string;
    step1Topic: string;
    step1Payload: Record<string, unknown>;
    originReplica: string;
  }): Promise<{ readonly created: boolean; readonly record: SagaRecord }> {
    const sagaId = `saga-${input.chirpId}`;
    const now = new Date();
    const nowIso = now.toISOString();
    const initialEnvelope = {
      metadata: {
        instanceId: sagaId as SagaInstanceId,
        sagaId: 'chirp-publish-saga',
        version: 1,
        status: 'running',
        durability: 't1',
        createdAt: now,
        updatedAt: now,
      },
      state: {
        sagaId,
        chirpId: input.chirpId,
        status: 'running',
        failStep3: input.failStep3,
        stepsCompleted: [],
        compensatedSteps: [],
        attempts: 1,
      },
    };
    const initialTransition = {
      instanceId: sagaId,
      version: 1,
      messageId: `${sagaId}:init`,
      messageType: 'SagaStarted',
      timestamp: nowIso,
    };

    const res = await this.pool.query(
      `
      WITH ins_s3 AS (
        INSERT INTO s3_sagas (
          saga_id, chirp_id, status, fail_step3, delay_ms,
          steps_completed, compensated_steps, attempts, worker_replicas
        )
        VALUES ($1, $2, 'running', $3, $4, '[]'::jsonb, '[]'::jsonb, 1, $10::jsonb)
        ON CONFLICT (chirp_id) DO NOTHING
        RETURNING saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
      ),
      ins_state AS (
        INSERT INTO saga_runtime_state (instance_id, saga_id, version, envelope)
        SELECT $1, 'chirp-publish-saga', 1, $5::jsonb FROM ins_s3
        ON CONFLICT (instance_id) DO NOTHING
      ),
      ins_corr AS (
        INSERT INTO saga_runtime_correlation (id, saga_id, correlation_key, instance_id)
        SELECT $6::uuid, 'chirp-publish-saga', $1, $1 FROM ins_s3
        ON CONFLICT (saga_id, correlation_key) DO NOTHING
      ),
      ins_trans AS (
        INSERT INTO saga_runtime_transition (instance_id, version, record)
        SELECT $1, 1, $7::jsonb FROM ins_s3
        ON CONFLICT (instance_id, version) DO NOTHING
      ),
      ins_outbox AS (
        INSERT INTO saga_effect_outbox (outbox_id, instance_id, topic, payload, status, next_attempt_at)
        SELECT $8, $1, $11, $9::jsonb, 'pending', NOW() + interval '1500 milliseconds'
        FROM ins_s3
        ON CONFLICT (outbox_id) DO NOTHING
      ),
      rows AS (
        SELECT TRUE AS created, * FROM ins_s3
        UNION ALL
        SELECT FALSE AS created, saga_id, chirp_id, status, fail_step3, delay_ms,
               steps_completed, compensated_steps, attempts, worker_replicas
        FROM s3_sagas
        WHERE chirp_id = $2 AND NOT EXISTS (SELECT 1 FROM ins_s3)
      )
      SELECT * FROM rows LIMIT 1
      `,
      [
        sagaId,
        input.chirpId,
        input.failStep3,
        input.delayMs,
        JSON.stringify(initialEnvelope),
        crypto.randomUUID(),
        JSON.stringify(initialTransition),
        input.step1OutboxId,
        JSON.stringify(input.step1Payload),
        JSON.stringify([input.originReplica]),
        input.step1Topic,
      ],
    );
    const row = res.rows[0];
    return {
      created: Boolean(row.created),
      record: rowToSagaRecord(row),
    };
  }

  /**
   * Step 1 Single-CTE: `(applied_key + s3_quota_reservations + s3_sagas + saga_runtime_state +
   * saga_runtime_transition + settle prev outbox + insert step2 #2543 outbox)` in ONE PG query.
   */
  async step1ReserveQuotaCte(input: {
    sagaId: string;
    chirpId: string;
    prevOutboxId?: string;
    nextOutboxId: string;
    nextTopic: string;
    nextPayload: Record<string, unknown>;
    replicaId: string;
    stepKey?: string;
  }): Promise<StepCteResult> {
    const stepKey = input.stepKey ?? `${input.sagaId}:step1_reserve_quota`;
    const transitionRecord = {
      instanceId: input.sagaId,
      version: 2,
      messageId: `${input.sagaId}:step1`,
      messageType: 'QuotaReserved',
      replicaId: input.replicaId,
      timestamp: new Date().toISOString(),
    };

    const res = await this.pool.query(
      `
      WITH key_ins AS (
        INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash)
        VALUES ($1, $2)
        ON CONFLICT (instance_id, key_hash) DO NOTHING
        RETURNING 1
      ),
      upd_s3 AS (
        UPDATE s3_sagas
        SET
          steps_completed = CASE
            WHEN steps_completed @> '["reserve_quota"]'::jsonb THEN steps_completed
            ELSE steps_completed || '["reserve_quota"]'::jsonb
          END,
          worker_replicas = CASE
            WHEN worker_replicas @> to_jsonb($8::text) THEN worker_replicas
            ELSE worker_replicas || to_jsonb($8::text)
          END,
          updated_at = NOW()
        WHERE saga_id = $1 AND status = 'running' AND EXISTS (SELECT 1 FROM key_ins)
        RETURNING saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
      ),
      quota_ins AS (
        INSERT INTO s3_quota_reservations (chirp_id, status)
        SELECT $3, 'reserved' FROM upd_s3
        ON CONFLICT (chirp_id) DO NOTHING
      ),
      state_upd AS (
        UPDATE saga_runtime_state s
        SET
          version = s.version + 1,
          envelope = jsonb_set(
            jsonb_set(s.envelope, '{metadata,version}', to_jsonb(s.version + 1), true),
            '{state,stepsCompleted}',
            u.steps_completed,
            true
          ),
          updated_at = NOW()
        FROM upd_s3 u
        WHERE s.instance_id = u.saga_id
        RETURNING s.instance_id, s.version
      ),
      trans_ins AS (
        INSERT INTO saga_runtime_transition (instance_id, version, record)
        SELECT instance_id, version, $4::jsonb FROM state_upd
        ON CONFLICT (instance_id, version) DO NOTHING
      ),
      outbox_prev AS (
        UPDATE saga_effect_outbox
        SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, NOW())
        WHERE outbox_id = $5::text AND $5::text IS NOT NULL AND EXISTS (SELECT 1 FROM key_ins)
      ),
      outbox_next AS (
        INSERT INTO saga_effect_outbox (outbox_id, instance_id, topic, payload, status, next_attempt_at)
        SELECT $6, u.saga_id, $9, $7::jsonb, 'pending', NOW() + interval '1500 milliseconds'
        FROM upd_s3 u
        ON CONFLICT (outbox_id) DO NOTHING
      ),
      rows AS (
        SELECT TRUE AS applied, * FROM upd_s3
        UNION ALL
        SELECT FALSE AS applied, saga_id, chirp_id, status, fail_step3, delay_ms,
               steps_completed, compensated_steps, attempts, worker_replicas
        FROM s3_sagas
        WHERE saga_id = $1 AND NOT EXISTS (SELECT 1 FROM upd_s3)
      )
      SELECT * FROM rows LIMIT 1
      `,
      [
        input.sagaId,
        stepKey,
        input.chirpId,
        JSON.stringify(transitionRecord),
        input.prevOutboxId ?? null,
        input.nextOutboxId,
        JSON.stringify(input.nextPayload),
        input.replicaId,
        input.nextTopic,
      ],
    );
    const row = res.rows[0];
    if (!row) return { applied: false, record: null };
    return { applied: Boolean(row.applied), record: rowToSagaRecord(row) };
  }

  /**
   * Step 2 Single-CTE: `(applied_key + s3_chirps + s3_sagas + saga_runtime_state +
   * saga_runtime_transition + settle prev outbox + insert delayed/immediate step3 #2543 outbox)`.
   */
  async step2PersistChirpCte(input: {
    sagaId: string;
    chirpId: string;
    delayMs: number;
    prevOutboxId?: string;
    nextOutboxId: string;
    nextTopic: string;
    nextPayload: Record<string, unknown>;
    replicaId: string;
    stepKey?: string;
  }): Promise<StepCteResult> {
    const stepKey = input.stepKey ?? `${input.sagaId}:step2_persist_chirp`;
    const transitionRecord = {
      instanceId: input.sagaId,
      version: 3,
      messageId: `${input.sagaId}:step2`,
      messageType: 'ChirpPersisted',
      replicaId: input.replicaId,
      timestamp: new Date().toISOString(),
    };
    const outboxGraceMs = Math.max(0, input.delayMs) + 1500;

    const res = await this.pool.query(
      `
      WITH key_ins AS (
        INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash)
        VALUES ($1, $2)
        ON CONFLICT (instance_id, key_hash) DO NOTHING
        RETURNING 1
      ),
      upd_s3 AS (
        UPDATE s3_sagas
        SET
          steps_completed = CASE
            WHEN steps_completed @> '["persist_chirp"]'::jsonb THEN steps_completed
            ELSE steps_completed || '["persist_chirp"]'::jsonb
          END,
          worker_replicas = CASE
            WHEN worker_replicas @> to_jsonb($8::text) THEN worker_replicas
            ELSE worker_replicas || to_jsonb($8::text)
          END,
          updated_at = NOW()
        WHERE saga_id = $1 AND status = 'running' AND EXISTS (SELECT 1 FROM key_ins)
        RETURNING saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
      ),
      chirp_ins AS (
        INSERT INTO s3_chirps (chirp_id)
        SELECT $3 FROM upd_s3
        ON CONFLICT (chirp_id) DO NOTHING
      ),
      state_upd AS (
        UPDATE saga_runtime_state s
        SET
          version = s.version + 1,
          envelope = jsonb_set(
            jsonb_set(s.envelope, '{metadata,version}', to_jsonb(s.version + 1), true),
            '{state,stepsCompleted}',
            u.steps_completed,
            true
          ),
          updated_at = NOW()
        FROM upd_s3 u
        WHERE s.instance_id = u.saga_id
        RETURNING s.instance_id, s.version
      ),
      trans_ins AS (
        INSERT INTO saga_runtime_transition (instance_id, version, record)
        SELECT instance_id, version, $4::jsonb FROM state_upd
        ON CONFLICT (instance_id, version) DO NOTHING
      ),
      outbox_prev AS (
        UPDATE saga_effect_outbox
        SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, NOW())
        WHERE outbox_id = $5::text AND $5::text IS NOT NULL AND EXISTS (SELECT 1 FROM key_ins)
      ),
      outbox_next AS (
        INSERT INTO saga_effect_outbox (outbox_id, instance_id, topic, payload, status, next_attempt_at)
        SELECT $6, u.saga_id, $10, $7::jsonb, 'pending', NOW() + ($9::int * interval '1 millisecond')
        FROM upd_s3 u
        ON CONFLICT (outbox_id) DO NOTHING
      ),
      rows AS (
        SELECT TRUE AS applied, * FROM upd_s3
        UNION ALL
        SELECT FALSE AS applied, saga_id, chirp_id, status, fail_step3, delay_ms,
               steps_completed, compensated_steps, attempts, worker_replicas
        FROM s3_sagas
        WHERE saga_id = $1 AND NOT EXISTS (SELECT 1 FROM upd_s3)
      )
      SELECT * FROM rows LIMIT 1
      `,
      [
        input.sagaId,
        stepKey,
        input.chirpId,
        JSON.stringify(transitionRecord),
        input.prevOutboxId ?? null,
        input.nextOutboxId,
        JSON.stringify(input.nextPayload),
        input.replicaId,
        outboxGraceMs,
        input.nextTopic,
      ],
    );
    const row = res.rows[0];
    if (!row) return { applied: false, record: null };
    return { applied: Boolean(row.applied), record: rowToSagaRecord(row) };
  }

  /**
   * Step 3 / Compensate Single-CTE: atomically commits `(applied_key + s3_audits or s3_chirps delete +
   * s3_quota_reservations delete + s3_sagas terminal update + saga_runtime_state + saga_runtime_transition +
   * settle #2543 outbox + optional pg_notify('s3_done', sagaId))` in ONE PG query.
   */
  async step3CompleteOrCompensateCte(input: {
    sagaId: string;
    chirpId: string;
    failStep3: boolean;
    prevOutboxId?: string;
    replicaId: string;
    notifyDone?: boolean;
    stepKey?: string;
  }): Promise<StepCteResult> {
    const stepKey = input.stepKey ?? `${input.sagaId}:step3_notify_audit`;
    const transitionRecord = {
      instanceId: input.sagaId,
      version: 4,
      messageId: `${input.sagaId}:step3`,
      messageType: input.failStep3 ? 'AuditFailed' : 'AuditNotified',
      replicaId: input.replicaId,
      timestamp: new Date().toISOString(),
    };

    const sql = input.failStep3
      ? `
        WITH key_ins AS (
          INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash)
          VALUES ($1, $2)
          ON CONFLICT (instance_id, key_hash) DO NOTHING
          RETURNING 1
        ),
        upd_s3 AS (
          UPDATE s3_sagas
          SET
            status = 'compensated',
            compensated_steps = '["release_chirp","release_quota"]'::jsonb,
            worker_replicas = CASE
              WHEN worker_replicas @> to_jsonb($6::text) THEN worker_replicas
              ELSE worker_replicas || to_jsonb($6::text)
            END,
            updated_at = NOW()
          WHERE saga_id = $1 AND status = 'running' AND EXISTS (SELECT 1 FROM key_ins)
          RETURNING saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
        ),
        chirp_del AS (
          DELETE FROM s3_chirps WHERE chirp_id = $3 AND EXISTS (SELECT 1 FROM upd_s3)
        ),
        quota_del AS (
          DELETE FROM s3_quota_reservations WHERE chirp_id = $3 AND EXISTS (SELECT 1 FROM upd_s3)
        ),
        state_upd AS (
          UPDATE saga_runtime_state s
          SET
            version = s.version + 1,
            envelope = jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(s.envelope, '{metadata,version}', to_jsonb(s.version + 1), true),
                  '{metadata,status}', '"compensated"'::jsonb, true
                ),
                '{state,status}', '"compensated"'::jsonb, true
              ),
              '{state,compensatedSteps}', '["release_chirp","release_quota"]'::jsonb, true
            ),
            updated_at = NOW()
          FROM upd_s3 u
          WHERE s.instance_id = u.saga_id
          RETURNING s.instance_id, s.version
        ),
        trans_ins AS (
          INSERT INTO saga_runtime_transition (instance_id, version, record)
          SELECT instance_id, version, $4::jsonb FROM state_upd
          ON CONFLICT (instance_id, version) DO NOTHING
        ),
        outbox_settle AS (
          UPDATE saga_effect_outbox
          SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, NOW())
          WHERE (outbox_id = $5::text OR instance_id = $1)
            AND status = 'pending'
            AND EXISTS (SELECT 1 FROM key_ins)
        ),
        rows AS (
          SELECT TRUE AS applied, * FROM upd_s3
          UNION ALL
          SELECT FALSE AS applied, saga_id, chirp_id, status, fail_step3, delay_ms,
                 steps_completed, compensated_steps, attempts, worker_replicas
          FROM s3_sagas
          WHERE saga_id = $1 AND NOT EXISTS (SELECT 1 FROM upd_s3)
        )
        SELECT r.*, CASE WHEN $7::boolean AND r.applied THEN pg_notify('s3_done', json_build_object('sagaId', r.saga_id, 'chirpId', r.chirp_id, 'status', r.status, 'failStep3', r.fail_step3, 'delayMs', r.delay_ms, 'stepsCompleted', r.steps_completed, 'compensatedSteps', r.compensated_steps, 'attempts', r.attempts)::text) ELSE NULL END AS _notified
        FROM rows r LIMIT 1
      `
      : `
        WITH key_ins AS (
          INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash)
          VALUES ($1, $2)
          ON CONFLICT (instance_id, key_hash) DO NOTHING
          RETURNING 1
        ),
        upd_s3 AS (
          UPDATE s3_sagas
          SET
            status = 'completed',
            steps_completed = CASE
              WHEN steps_completed @> '["notify_audit"]'::jsonb THEN steps_completed
              ELSE steps_completed || '["notify_audit"]'::jsonb
            END,
            worker_replicas = CASE
              WHEN worker_replicas @> to_jsonb($6::text) THEN worker_replicas
              ELSE worker_replicas || to_jsonb($6::text)
            END,
            updated_at = NOW()
          WHERE saga_id = $1 AND status = 'running' AND EXISTS (SELECT 1 FROM key_ins)
          RETURNING saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
        ),
        audit_ins AS (
          INSERT INTO s3_audits (chirp_id)
          SELECT $3 FROM upd_s3
          ON CONFLICT (chirp_id) DO NOTHING
        ),
        quota_del AS (
          DELETE FROM s3_quota_reservations WHERE chirp_id = $3 AND EXISTS (SELECT 1 FROM upd_s3)
        ),
        state_upd AS (
          UPDATE saga_runtime_state s
          SET
            version = s.version + 1,
            envelope = jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(s.envelope, '{metadata,version}', to_jsonb(s.version + 1), true),
                  '{metadata,status}', '"completed"'::jsonb, true
                ),
                '{state,status}', '"completed"'::jsonb, true
              ),
              '{state,stepsCompleted}', u.steps_completed, true
            ),
            updated_at = NOW()
          FROM upd_s3 u
          WHERE s.instance_id = u.saga_id
          RETURNING s.instance_id, s.version
        ),
        trans_ins AS (
          INSERT INTO saga_runtime_transition (instance_id, version, record)
          SELECT instance_id, version, $4::jsonb FROM state_upd
          ON CONFLICT (instance_id, version) DO NOTHING
        ),
        outbox_settle AS (
          UPDATE saga_effect_outbox
          SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, NOW())
          WHERE (outbox_id = $5::text OR instance_id = $1)
            AND status = 'pending'
            AND EXISTS (SELECT 1 FROM key_ins)
        ),
        rows AS (
          SELECT TRUE AS applied, * FROM upd_s3
          UNION ALL
          SELECT FALSE AS applied, saga_id, chirp_id, status, fail_step3, delay_ms,
                 steps_completed, compensated_steps, attempts, worker_replicas
          FROM s3_sagas
          WHERE saga_id = $1 AND NOT EXISTS (SELECT 1 FROM upd_s3)
        )
        SELECT r.*, CASE WHEN $7::boolean AND r.applied THEN pg_notify('s3_done', json_build_object('sagaId', r.saga_id, 'chirpId', r.chirp_id, 'status', r.status, 'failStep3', r.fail_step3, 'delayMs', r.delay_ms, 'stepsCompleted', r.steps_completed, 'compensatedSteps', r.compensated_steps, 'attempts', r.attempts)::text) ELSE NULL END AS _notified
        FROM rows r LIMIT 1
      `;

    const res = await this.pool.query(sql, [
      input.sagaId,
      stepKey,
      input.chirpId,
      JSON.stringify(transitionRecord),
      input.prevOutboxId ?? null,
      input.replicaId,
      input.notifyDone === true,
    ]);
    const row = res.rows[0];
    if (!row) return { applied: false, record: null };
    return { applied: Boolean(row.applied), record: rowToSagaRecord(row) };
  }

  async getSaga(sagaId: string): Promise<SagaRecord | null> {
    const res = await this.pool.query(
      `SELECT saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
       FROM s3_sagas WHERE saga_id = $1`,
      [sagaId],
    );
    return res.rows[0] ? rowToSagaRecord(res.rows[0]) : null;
  }

  async listIncomplete(): Promise<SagaRecord[]> {
    const res = await this.pool.query(
      `SELECT saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas
       FROM s3_sagas WHERE status = 'running' ORDER BY created_at ASC`,
    );
    return res.rows.map(rowToSagaRecord);
  }

  async incrementAttempt(sagaId: string): Promise<SagaRecord | null> {
    const res = await this.pool.query(
      `UPDATE s3_sagas SET attempts = attempts + 1, updated_at = NOW()
       WHERE saga_id = $1
       RETURNING saga_id, chirp_id, status, fail_step3, delay_ms, steps_completed, compensated_steps, attempts, worker_replicas`,
      [sagaId],
    );
    return res.rows[0] ? rowToSagaRecord(res.rows[0]) : null;
  }

  async stats(): Promise<SagaStatsSnapshot> {
    const res = await this.pool.query(`
      SELECT
        (SELECT COUNT(*) FILTER (WHERE status = 'completed')::int FROM s3_sagas) AS completed_sagas,
        (SELECT COUNT(*) FILTER (WHERE status = 'compensated')::int FROM s3_sagas) AS compensated_sagas,
        (SELECT COUNT(*) FILTER (WHERE status = 'running')::int FROM s3_sagas) AS running_sagas,
        (SELECT COUNT(*)::int FROM s3_quota_reservations) AS reserved_quota,
        (SELECT COUNT(*)::int FROM s3_chirps) AS active_chirps,
        (SELECT COUNT(*)::int FROM s3_audits) AS audit_records,
        (
          SELECT COUNT(*)::int
          FROM s3_quota_reservations q
          LEFT JOIN s3_sagas s ON s.chirp_id = q.chirp_id
          WHERE s.status IS NULL OR s.status <> 'running'
        ) AS leaked_quota
    `);
    const r = res.rows[0] ?? {};
    return {
      completedSagas: Number(r.completed_sagas ?? 0),
      compensatedSagas: Number(r.compensated_sagas ?? 0),
      runningSagas: Number(r.running_sagas ?? 0),
      reservedQuota: Number(r.reserved_quota ?? 0),
      activeChirps: Number(r.active_chirps ?? 0),
      auditRecords: Number(r.audit_records ?? 0),
      leakedQuota: Number(r.leaked_quota ?? 0),
    };
  }

  // ===========================================================================
  // #2543 Outbox Recovery & Stats
  // ===========================================================================

  async claimDueOutboxRows(limit = 32): Promise<OutboxDueRow[]> {
    const res = await this.pool.query(
      `
      WITH due AS (
        SELECT outbox_id
        FROM saga_effect_outbox
        WHERE status = 'pending' AND next_attempt_at <= NOW()
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE saga_effect_outbox o
      SET attempts = o.attempts + 1,
          next_attempt_at = NOW() + interval '1500 milliseconds'
      FROM due
      WHERE o.outbox_id = due.outbox_id
      RETURNING o.outbox_id, o.instance_id, o.topic, o.payload, o.attempts
      `,
      [limit],
    );
    const rows = res.rows.map((r: Record<string, unknown>) => ({
      outboxId: String(r.outbox_id),
      instanceId: String(r.instance_id),
      topic: String(r.topic),
      payload: (r.payload ?? {}) as Record<string, unknown>,
      attempts: Number(r.attempts ?? 1),
    }));
    if (rows.length > 0) {
      this.#recoveredOutboxCount += rows.length;
    }
    return rows;
  }

  async markOutboxDispatched(outboxId: string): Promise<void> {
    await this.pool.query(
      `UPDATE saga_effect_outbox
       SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, NOW())
       WHERE outbox_id = $1 AND status = 'pending'`,
      [outboxId],
    );
  }

  async markOutboxDeadLetter(outboxId: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE saga_effect_outbox
       SET status = 'dead_lettered', last_error = $2
       WHERE outbox_id = $1`,
      [outboxId, error.slice(0, 500)],
    );
  }

  async outboxStats(): Promise<OutboxStatsSnapshot> {
    const res = await this.pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
        COUNT(*) FILTER (WHERE status = 'dispatched')::int AS dispatched_count,
        COUNT(*) FILTER (WHERE status = 'dead_lettered')::int AS dead_lettered_count,
        COUNT(*)::int AS total_rows
      FROM saga_effect_outbox
    `);
    const r = res.rows[0] ?? {};
    return {
      pendingCount: Number(r.pending_count ?? 0),
      dispatchedCount: Number(r.dispatched_count ?? 0),
      deadLetteredCount: Number(r.dead_lettered_count ?? 0),
      recoveredCount: this.#recoveredOutboxCount,
      totalRows: Number(r.total_rows ?? 0),
    };
  }
}

export { appendUnique };
