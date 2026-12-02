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
);

CREATE INDEX IF NOT EXISTS queue_jobs_claim_idx
  ON queue_jobs (available_at, created_at, id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS queue_jobs_lease_idx
  ON queue_jobs (lease_until)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS queue_jobs_processed_created_idx
  ON queue_jobs (created_at DESC)
  WHERE status = 'processed';
