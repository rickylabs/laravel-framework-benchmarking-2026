import "reflect-metadata";
import { DataSource } from "typeorm";
import { getTypeOrmOptions } from "./db-config";

const SEED_TIMESTAMP = "2026-01-01 00:00:00";
const AUTHOR_COUNT = 10;
const CHIRP_COUNT = 200;

async function migrate(): Promise<void> {
  const dataSource = new DataSource(getTypeOrmOptions());
  await dataSource.initialize();

  try {
    await dataSource.query(`
      CREATE TABLE IF NOT EXISTS authors (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NULL DEFAULT NULL,
        updated_at TIMESTAMP NULL DEFAULT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await dataSource.query(`
      CREATE TABLE IF NOT EXISTS chirps (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        text VARCHAR(255) NOT NULL,
        author_id BIGINT UNSIGNED NOT NULL,
        created_at TIMESTAMP NULL DEFAULT NULL,
        updated_at TIMESTAMP NULL DEFAULT NULL,
        INDEX chirps_author_id_index (author_id),
        CONSTRAINT chirps_author_id_foreign FOREIGN KEY (author_id) REFERENCES authors (id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const authorValues: Array<number | string> = [];
    const authorPlaceholders: string[] = [];
    for (let id = 1; id <= AUTHOR_COUNT; id++) {
      authorPlaceholders.push("(?, ?, ?, ?)");
      authorValues.push(id, `author${id}`, SEED_TIMESTAMP, SEED_TIMESTAMP);
    }
    await dataSource.query(
      `INSERT IGNORE INTO authors (id, username, created_at, updated_at) VALUES ${authorPlaceholders.join(", ")}`,
      authorValues,
    );

    const chirpValues: Array<number | string> = [];
    const chirpPlaceholders: string[] = [];
    for (let id = 1; id <= CHIRP_COUNT; id++) {
      const authorId = ((id - 1) % AUTHOR_COUNT) + 1;
      chirpPlaceholders.push("(?, ?, ?, ?, ?)");
      chirpValues.push(id, `Chirp ${id}`, authorId, SEED_TIMESTAMP, SEED_TIMESTAMP);
    }
    await dataSource.query(
      `INSERT IGNORE INTO chirps (id, text, author_id, created_at, updated_at) VALUES ${chirpPlaceholders.join(", ")}`,
      chirpValues,
    );

    console.log(`Migrated and seeded NestJS MySQL: ${AUTHOR_COUNT} authors, ${CHIRP_COUNT} chirps.`);
  } finally {
    await dataSource.destroy();
  }
}

void migrate().catch((err) => {
  console.error("NestJS migration failed:", err);
  process.exit(1);
});
