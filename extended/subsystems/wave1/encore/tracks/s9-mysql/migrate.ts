import mysql, { type PoolOptions, type RowDataPacket } from "mysql2/promise";

const AUTHOR_COUNT = 10;
const CHIRP_COUNT = 1000;
const SEED_TIMESTAMP = "2026-01-01 00:00:00.000";
const CATEGORIES = ["tech", "news", "ops", "bench"] as const;

function getPoolOptions(): PoolOptions {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    const parsed = new URL(databaseUrl);
    return {
      host: parsed.hostname || "db",
      port: parsed.port ? Number(parsed.port) : 3306,
      user: decodeURIComponent(parsed.username || "root"),
      password: parsed.password ? decodeURIComponent(parsed.password) : "root",
      database: parsed.pathname.replace(/^\//, "") || "chirper",
      timezone: "Z",
      connectionLimit: 2,
      allowPublicKeyRetrieval: true,
    };
  }
  const port = Number(process.env.DB_PORT ?? "3306");
  return {
    host: process.env.DB_HOST || "db",
    port: Number.isSafeInteger(port) && port > 0 ? port : 3306,
    user: process.env.DB_USERNAME || process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "root",
    database: process.env.DB_DATABASE || process.env.DB_NAME || "chirper",
    timezone: "Z",
    connectionLimit: 2,
    allowPublicKeyRetrieval: true,
  };
}

async function migrate(): Promise<void> {
  const pool = mysql.createPool(getPoolOptions());
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS authors (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(255) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS chirps (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        text VARCHAR(255) NOT NULL,
        author_id BIGINT UNSIGNED NOT NULL,
        attributes JSON NOT NULL,
        counter INT NOT NULL DEFAULT 0,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        INDEX chirps_author_id_idx (author_id),
        CONSTRAINT chirps_author_id_fk FOREIGN KEY (author_id) REFERENCES authors(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const authorPh: string[] = [];
    const authorVals: Array<number | string> = [];
    for (let id = 1; id <= AUTHOR_COUNT; id++) {
      authorPh.push("(?, ?)");
      authorVals.push(id, `author${id}`);
    }
    await pool.query(
      `INSERT IGNORE INTO authors (id, username) VALUES ${authorPh.join(", ")}`,
      authorVals,
    );

    const batchSize = 200;
    for (let start = 1; start <= CHIRP_COUNT; start += batchSize) {
      const end = Math.min(CHIRP_COUNT, start + batchSize - 1);
      const ph: string[] = [];
      const vals: Array<number | string> = [];
      for (let id = start; id <= end; id++) {
        const authorId = 1 + ((id - 1) % AUTHOR_COUNT);
        const attrs = JSON.stringify({
          category: CATEGORIES[(id - 1) % CATEGORIES.length],
          priority: 1 + ((id - 1) % 5),
          verified: id % 2 === 0,
          region: id % 3 === 0 ? "eu" : "us",
        });
        ph.push("(?, ?, ?, ?, 0, ?)");
        vals.push(id, `Chirp ${id}`, authorId, attrs, SEED_TIMESTAMP);
      }
      await pool.query(
        `INSERT IGNORE INTO chirps (id, text, author_id, attributes, counter, created_at) VALUES ${ph.join(", ")}`,
        vals,
      );
    }

    const [maxRows] = await pool.query<RowDataPacket[]>(
      "SELECT COALESCE(MAX(id), 1000) AS max_id FROM chirps",
    );
    const nextAuto = Math.max(1001, Number(maxRows[0]?.max_id ?? 1000) + 1);
    await pool.query(`ALTER TABLE chirps AUTO_INCREMENT = ${nextAuto}`);

    console.log(
      `Wave1 Encore S9 (mysql) migrated: ${AUTHOR_COUNT} authors, ${CHIRP_COUNT} chirps.`,
    );
  } finally {
    await pool.end();
  }
}

await migrate();
