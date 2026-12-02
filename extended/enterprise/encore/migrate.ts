import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const V2_MIGRATION_VERSION = 3;

function getConnectionConfig(): pg.PoolConfig {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    return { connectionString: databaseUrl, max: 2 };
  }
  const port = Number(process.env.DB_PORT ?? "5432");
  return {
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number.isSafeInteger(port) && port > 0 ? port : 5432,
    user: process.env.DB_USERNAME || "postgres",
    password: process.env.DB_PASSWORD || undefined,
    database: process.env.DB_DATABASE || "chirper",
    max: 2,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function migrateV1(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version BIGINT NOT NULL PRIMARY KEY,
      dirty BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);

  const migrationsDir = path.resolve(process.cwd(), "chirps/migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+_.*\.up\.sql$/.test(f))
    .sort((a, b) => {
      const va = Number.parseInt(a.split("_", 1)[0], 10);
      const vb = Number.parseInt(b.split("_", 1)[0], 10);
      return va - vb;
    });

  for (const file of files) {
    const version = Number.parseInt(file.split("_", 1)[0], 10);
    const existing = await pool.query<{ version: string; dirty: boolean }>(
      "SELECT version, dirty FROM schema_migrations WHERE version = $1",
      [version],
    );
    if (existing.rowCount && existing.rowCount > 0 && !existing.rows[0].dirty) {
      continue;
    }

    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        `INSERT INTO schema_migrations (version, dirty)
         VALUES ($1, FALSE)
         ON CONFLICT (version) DO UPDATE SET dirty = FALSE`,
        [version],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  const counts = await pool.query<{ authors: number; chirps: number }>(
    "SELECT (SELECT COUNT(*)::int FROM authors) AS authors, (SELECT COUNT(*)::int FROM chirps) AS chirps",
  );
  const row = counts.rows[0];
  console.log(`Migrated v1 Postgres: ${row.authors} authors, ${row.chirps} chirps.`);
}

async function migrateV2(pool: pg.Pool): Promise<void> {
  const maxAttempts = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query("ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT NULL");
      await client.query(
        `INSERT INTO schema_migrations (version, dirty)
         VALUES ($1, FALSE)
         ON CONFLICT (version) DO UPDATE SET dirty = FALSE`,
        [V2_MIGRATION_VERSION],
      );
      await client.query("COMMIT");
      console.log("Migrated v2 Postgres: added chirps.tags column.");
      return;
    } catch (err: unknown) {
      await client.query("ROLLBACK").catch(() => {});
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === "55P03" && attempt < maxAttempts) {
        await sleep(50 * attempt);
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? "v1";
  const pool = new pg.Pool(getConnectionConfig());
  try {
    if (mode === "v2") {
      await migrateV2(pool);
    } else if (mode === "v1") {
      await migrateV1(pool);
    } else {
      throw new Error(`Unknown migrate mode: ${mode}`);
    }
  } finally {
    await pool.end();
  }
}

await main();
