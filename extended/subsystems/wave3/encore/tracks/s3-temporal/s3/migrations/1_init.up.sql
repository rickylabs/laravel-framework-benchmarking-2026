CREATE TABLE IF NOT EXISTS saga_runs (
  saga_id TEXT PRIMARY KEY,
  chirp_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  fail_step3 BOOLEAN NOT NULL DEFAULT FALSE,
  delay_ms INT NOT NULL DEFAULT 0,
  steps_completed JSONB NOT NULL DEFAULT '[]'::jsonb,
  compensated_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempts INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saga_quota_reservations (
  chirp_id TEXT PRIMARY KEY,
  saga_id TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saga_chirps (
  chirp_id TEXT PRIMARY KEY,
  saga_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS saga_audits (
  chirp_id TEXT PRIMARY KEY,
  saga_id TEXT NOT NULL
);
