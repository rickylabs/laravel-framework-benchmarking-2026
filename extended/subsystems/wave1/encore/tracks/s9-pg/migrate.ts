import fs from "node:fs";
import path from "node:path";
import pg from "pg";

function getConnectionConfig(): pg.PoolConfig {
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
  const pool = new pg.Pool(getConnectionConfig());
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version BIGINT NOT NULL PRIMARY KEY,
        dirty BOOLEAN NOT NULL DEFAULT FALSE
      )
    `);

    const migrationsDir = path.resolve(process.cwd(), "s9/migrations");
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
    console.log(
      `Wave1 Encore S9 (pg) migrated: ${row.authors} authors, ${row.chirps} chirps.`,
    );
  } finally {
    await pool.end();
  }
}

await migrate();
