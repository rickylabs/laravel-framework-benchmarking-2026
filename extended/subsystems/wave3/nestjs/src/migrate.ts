import { Pool, type PoolConfig } from "pg";

function getPoolConfig(): PoolConfig {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    return { connectionString: databaseUrl, max: 2 };
  }
  const port = Number(process.env.DB_PORT ?? "5432");
  return {
    host: process.env.DB_HOST || "db",
    port: Number.isSafeInteger(port) && port > 0 ? port : 5432,
    user: process.env.DB_USERNAME || "postgres",
    password: process.env.DB_PASSWORD || "postgres",
    database: process.env.DB_DATABASE || "chirper",
    max: 2,
  };
}

async function migrate(): Promise<void> {
  const pool = new Pool(getPoolConfig());
  try {
    await pool.query(`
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
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS saga_quota_reservations (
        chirp_id TEXT PRIMARY KEY,
        saga_id TEXT NOT NULL,
        status TEXT NOT NULL
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS saga_chirps (
        chirp_id TEXT PRIMARY KEY,
        saga_id TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS saga_audits (
        chirp_id TEXT PRIMARY KEY,
        saga_id TEXT NOT NULL
      )
    `);

    console.log("Wave3 NestJS S3 schema migrated.");
  } finally {
    await pool.end();
  }
}

void migrate().catch((err) => {
  console.error("Wave3 NestJS migration failed:", err);
  process.exit(1);
});
