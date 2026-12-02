import type { Pool, PoolClient } from 'pg';
import type {
  PrismaSagaStoreClient,
  PrismaSagaStoreTransaction,
} from '@netscript/plugin-sagas-core/stores';

interface Queryable {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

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
CREATE TABLE IF NOT EXISTS s3_sagas (
  saga_id TEXT PRIMARY KEY,
  chirp_id TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL,
  fail_step3 BOOLEAN NOT NULL DEFAULT FALSE,
  delay_ms INT NOT NULL DEFAULT 0,
  steps_completed JSONB NOT NULL DEFAULT '[]'::jsonb,
  compensated_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempts INT NOT NULL DEFAULT 1,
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

export async function ensureS3PostgresSchema(pool: Pool): Promise<void> {
  await pool.query(SCHEMA_SQL);
}

function buildTxDelegates(q: Queryable): PrismaSagaStoreTransaction {
  return {
    sagaRuntimeCommandAppliedKey: {
      async findUnique(args) {
        const key = args.where.saga_runtime_command_applied_key_identity;
        const res = await q.query(
          'SELECT instance_id, key_hash FROM saga_runtime_command_applied_key WHERE instance_id = $1 AND key_hash = $2',
          [key.instanceId, key.keyHash],
        );
        return res.rows[0] ?? null;
      },
      async createMany(args) {
        const res = await q.query(
          'INSERT INTO saga_runtime_command_applied_key (instance_id, key_hash) VALUES ($1, $2) ON CONFLICT (instance_id, key_hash) DO NOTHING',
          [args.data.instanceId, args.data.keyHash],
        );
        return { count: res.rowCount ?? 0 };
      },
    },
    sagaRuntimeState: {
      async findUnique(args) {
        const res = await q.query(
          'SELECT instance_id AS "instanceId", saga_id AS "sagaId", version, envelope FROM saga_runtime_state WHERE instance_id = $1',
          [args.where.instanceId],
        );
        const row = res.rows[0];
        return row
          ? {
            instanceId: String(row.instanceId),
            sagaId: String(row.sagaId),
            version: Number(row.version),
            envelope: row.envelope,
          }
          : null;
      },
      async findMany(args) {
        const dir = args?.orderBy?.instanceId === 'desc' ? 'DESC' : 'ASC';
        const res = await q.query(
          `SELECT instance_id AS "instanceId", saga_id AS "sagaId", version, envelope FROM saga_runtime_state ORDER BY instance_id ${dir}`,
        );
        return res.rows.map((row) => ({
          instanceId: String(row.instanceId),
          sagaId: String(row.sagaId),
          version: Number(row.version),
          envelope: row.envelope,
        }));
      },
      async create(args) {
        await q.query(
          'INSERT INTO saga_runtime_state (instance_id, saga_id, version, envelope) VALUES ($1, $2, $3, $4::jsonb)',
          [
            args.data.instanceId,
            args.data.sagaId,
            args.data.version,
            JSON.stringify(args.data.envelope),
          ],
        );
        return args.data;
      },
      async upsert(args) {
        await q.query(
          `INSERT INTO saga_runtime_state (instance_id, saga_id, version, envelope)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (instance_id) DO UPDATE SET
             saga_id = EXCLUDED.saga_id,
             version = EXCLUDED.version,
             envelope = EXCLUDED.envelope,
             updated_at = NOW()`,
          [
            args.create.instanceId,
            args.create.sagaId,
            args.create.version,
            JSON.stringify(args.create.envelope),
          ],
        );
        return args.create;
      },
      async updateMany(args) {
        const res = await q.query(
          'UPDATE saga_runtime_state SET saga_id = $1, version = $2, envelope = $3::jsonb, updated_at = NOW() WHERE instance_id = $4 AND version = $5',
          [
            args.data.sagaId,
            args.data.version,
            JSON.stringify(args.data.envelope),
            args.where.instanceId,
            args.where.version,
          ],
        );
        return { count: res.rowCount ?? 0 };
      },
      async deleteMany(args) {
        const res = await q.query(
          'DELETE FROM saga_runtime_state WHERE instance_id = $1',
          [args.where.instanceId],
        );
        return { count: res.rowCount ?? 0 };
      },
    },
    sagaRuntimeTransition: {
      async findMany(args) {
        const dir = args.orderBy.version === 'desc' ? 'DESC' : 'ASC';
        const res = await q.query(
          `SELECT instance_id AS "instanceId", version, record FROM saga_runtime_transition WHERE instance_id = $1 ORDER BY version ${dir}`,
          [args.where.instanceId],
        );
        return res.rows.map((row) => ({
          instanceId: String(row.instanceId),
          version: Number(row.version),
          record: row.record,
        }));
      },
      async create(args) {
        await q.query(
          'INSERT INTO saga_runtime_transition (instance_id, version, record) VALUES ($1, $2, $3::jsonb) ON CONFLICT (instance_id, version) DO NOTHING',
          [args.data.instanceId, args.data.version, JSON.stringify(args.data.record)],
        );
        return args.data;
      },
      async deleteMany(args) {
        const res = await q.query(
          'DELETE FROM saga_runtime_transition WHERE instance_id = $1',
          [args.where.instanceId],
        );
        return { count: res.rowCount ?? 0 };
      },
    },
    sagaRuntimeCorrelation: {
      async findUnique(args) {
        const key = args.where.sagaId_correlationKey;
        const res = await q.query(
          'SELECT saga_id AS "sagaId", correlation_key AS "correlationKey", instance_id AS "instanceId" FROM saga_runtime_correlation WHERE saga_id = $1 AND correlation_key = $2',
          [key.sagaId, key.correlationKey],
        );
        const row = res.rows[0];
        return row
          ? {
            sagaId: String(row.sagaId),
            correlationKey: String(row.correlationKey),
            instanceId: String(row.instanceId),
          }
          : null;
      },
      async upsert(args) {
        const id = crypto.randomUUID();
        await q.query(
          `INSERT INTO saga_runtime_correlation (id, saga_id, correlation_key, instance_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (saga_id, correlation_key) DO UPDATE SET
             instance_id = EXCLUDED.instance_id,
             updated_at = NOW()`,
          [id, args.create.sagaId, args.create.correlationKey, args.create.instanceId],
        );
        return args.create;
      },
      async deleteMany(args) {
        const res = await q.query(
          'DELETE FROM saga_runtime_correlation WHERE instance_id = $1',
          [args.where.instanceId],
        );
        return { count: res.rowCount ?? 0 };
      },
    },
  };
}

export function createPgPrismaSagaClient(pool: Pool): PrismaSagaStoreClient {
  const root = buildTxDelegates(pool);
  return {
    ...root,
    async $transaction<T>(handler: (tx: PrismaSagaStoreTransaction) => Promise<T>): Promise<T> {
      const client: PoolClient = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await handler(buildTxDelegates(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
