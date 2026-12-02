import "reflect-metadata";
import { DataSource } from "typeorm";
import { getS9TypeOrmOptions, resolveDbEngine } from "./s9/db-config";

const AUTHOR_COUNT = 10;
const CHIRP_COUNT = 1000;
const SEED_TIMESTAMP = "2026-01-01T00:00:00.000Z";
const SEED_TIMESTAMP_MYSQL = "2026-01-01 00:00:00.000";
const CATEGORIES = ["tech", "news", "ops", "bench"] as const;

function buildSeedAttributes(id: number): {
  category: string;
  priority: number;
  verified: boolean;
  region: string;
} {
  return {
    category: CATEGORIES[(id - 1) % CATEGORIES.length],
    priority: 1 + ((id - 1) % 5),
    verified: id % 2 === 0,
    region: id % 3 === 0 ? "eu" : "us",
  };
}

async function migratePostgres(ds: DataSource): Promise<void> {
  await ds.query(`
    CREATE TABLE IF NOT EXISTS authors (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(255) NOT NULL
    )
  `);

  await ds.query(`
    CREATE TABLE IF NOT EXISTS chirps (
      id BIGSERIAL PRIMARY KEY,
      text VARCHAR(255) NOT NULL,
      author_id BIGINT NOT NULL REFERENCES authors(id),
      attributes JSONB NOT NULL,
      counter INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await ds.query(
    "CREATE INDEX IF NOT EXISTS chirps_author_id_idx ON chirps (author_id)",
  );
  await ds.query(
    "CREATE INDEX IF NOT EXISTS chirps_attributes_gin_idx ON chirps USING GIN (attributes)",
  );

  const authorPlaceholders: string[] = [];
  const authorParams: Array<number | string> = [];
  for (let id = 1; id <= AUTHOR_COUNT; id++) {
    const base = authorParams.length;
    authorPlaceholders.push(`($${base + 1}, $${base + 2})`);
    authorParams.push(id, `author${id}`);
  }
  await ds.query(
    `INSERT INTO authors (id, username) VALUES ${authorPlaceholders.join(", ")} ON CONFLICT (id) DO NOTHING`,
    authorParams,
  );

  const batchSize = 200;
  for (let start = 1; start <= CHIRP_COUNT; start += batchSize) {
    const end = Math.min(CHIRP_COUNT, start + batchSize - 1);
    const placeholders: string[] = [];
    const params: Array<number | string> = [];
    for (let id = start; id <= end; id++) {
      const authorId = 1 + ((id - 1) % AUTHOR_COUNT);
      const attrs = JSON.stringify(buildSeedAttributes(id));
      const base = params.length;
      placeholders.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}::jsonb, 0, $${base + 5}::timestamptz)`,
      );
      params.push(id, `Chirp ${id}`, authorId, attrs, SEED_TIMESTAMP);
    }
    await ds.query(
      `INSERT INTO chirps (id, text, author_id, attributes, counter, created_at)
       VALUES ${placeholders.join(", ")}
       ON CONFLICT (id) DO NOTHING`,
      params,
    );
  }

  await ds.query(
    "SELECT setval(pg_get_serial_sequence('authors', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM authors), 10))",
  );
  await ds.query(
    "SELECT setval(pg_get_serial_sequence('chirps', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM chirps), 1000))",
  );
}

async function migrateMysql(ds: DataSource): Promise<void> {
  await ds.query(`
    CREATE TABLE IF NOT EXISTS authors (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(255) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await ds.query(`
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

  const authorPlaceholders: string[] = [];
  const authorParams: Array<number | string> = [];
  for (let id = 1; id <= AUTHOR_COUNT; id++) {
    authorPlaceholders.push("(?, ?)");
    authorParams.push(id, `author${id}`);
  }
  await ds.query(
    `INSERT IGNORE INTO authors (id, username) VALUES ${authorPlaceholders.join(", ")}`,
    authorParams,
  );

  const batchSize = 200;
  for (let start = 1; start <= CHIRP_COUNT; start += batchSize) {
    const end = Math.min(CHIRP_COUNT, start + batchSize - 1);
    const placeholders: string[] = [];
    const params: Array<number | string> = [];
    for (let id = start; id <= end; id++) {
      const authorId = 1 + ((id - 1) % AUTHOR_COUNT);
      const attrs = JSON.stringify(buildSeedAttributes(id));
      placeholders.push("(?, ?, ?, ?, 0, ?)");
      params.push(id, `Chirp ${id}`, authorId, attrs, SEED_TIMESTAMP_MYSQL);
    }
    await ds.query(
      `INSERT IGNORE INTO chirps (id, text, author_id, attributes, counter, created_at)
       VALUES ${placeholders.join(", ")}`,
      params,
    );
  }

  const maxRows = (await ds.query("SELECT COALESCE(MAX(id), 1000) AS max_id FROM chirps")) as Array<{
    max_id: string | number;
  }>;
  const nextAuto = Math.max(1001, Number(maxRows[0]?.max_id ?? 1000) + 1);
  await ds.query(`ALTER TABLE chirps AUTO_INCREMENT = ${nextAuto}`);
}

async function main(): Promise<void> {
  const engine = resolveDbEngine();
  const ds = new DataSource(getS9TypeOrmOptions());
  await ds.initialize();
  try {
    if (engine === "postgres") {
      await migratePostgres(ds);
    } else {
      await migrateMysql(ds);
    }
    console.log(`Wave1 NestJS S9 (${engine}) migrated: ${AUTHOR_COUNT} authors, ${CHIRP_COUNT} chirps.`);
  } finally {
    await ds.destroy();
  }
}

void main().catch((err) => {
  console.error("Wave1 NestJS S9 migration failed:", err);
  process.exit(1);
});
