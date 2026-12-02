import fs from "node:fs";
import path from "node:path";
import mariadb from "mariadb";
import { getMariaDbPoolConfig } from "./lib/db-config.js";

const SEED_TIMESTAMP = "2026-01-01 00:00:00";
const AUTHOR_COUNT = 10;
const CHIRP_COUNT = 200;

async function migrate(): Promise<void> {
  const { poolConfig } = getMariaDbPoolConfig();
  const conn = await mariadb.createConnection({
    ...poolConfig,
    multipleStatements: false,
  });

  try {
    const sqlPath = path.resolve(
      process.cwd(),
      "prisma/migrations/20261117000000_init/migration.sql",
    );
    const migrationSql = fs.readFileSync(sqlPath, "utf8");
    const statements = migrationSql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    for (const stmt of statements) {
      await conn.query(stmt);
    }

    const authorPlaceholders: string[] = [];
    const authorParams: Array<number | string> = [];
    for (let id = 1; id <= AUTHOR_COUNT; id++) {
      authorPlaceholders.push("(?, ?, ?, ?)");
      authorParams.push(id, `author${id}`, SEED_TIMESTAMP, SEED_TIMESTAMP);
    }
    await conn.query(
      `INSERT IGNORE INTO authors (id, username, created_at, updated_at) VALUES ${authorPlaceholders.join(", ")}`,
      authorParams,
    );

    const chirpPlaceholders: string[] = [];
    const chirpParams: Array<number | string> = [];
    for (let id = 1; id <= CHIRP_COUNT; id++) {
      const authorId = ((id - 1) % AUTHOR_COUNT) + 1;
      chirpPlaceholders.push("(?, ?, ?, ?, ?)");
      chirpParams.push(id, `Chirp ${id}`, authorId, SEED_TIMESTAMP, SEED_TIMESTAMP);
    }
    await conn.query(
      `INSERT IGNORE INTO chirps (id, text, author_id, created_at, updated_at) VALUES ${chirpPlaceholders.join(", ")}`,
      chirpParams,
    );

    console.log(`Migrated and seeded Next.js MySQL: ${AUTHOR_COUNT} authors, ${CHIRP_COUNT} chirps.`);
  } finally {
    await conn.end();
  }
}

void migrate().catch((err) => {
  console.error("Next.js migration failed:", err);
  process.exit(1);
});
