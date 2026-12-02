/**
 * Standalone idempotent SQL DDL + seed runner for compiled `chirper` binaries.
 *
 * Applies the exact `20260101000000_init/migration.sql` DDL for the active provider
 * through the already-bundled Prisma driver adapter (zero Deno/Prisma CLI needed at runtime),
 * then invokes `seedChirperFixtures`.
 *
 * @module
 */

import { seedChirperFixtures } from './chirper-seed.ts';
import type { ChirperDatabaseHandle, ChirperDbProvider } from './types.ts';

const MYSQL_INIT_DDL: readonly string[] = [
  [
    'CREATE TABLE `authors` (',
    '  `id` INTEGER NOT NULL AUTO_INCREMENT,',
    '  `username` VARCHAR(255) NOT NULL,',
    '  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),',
    '  `updated_at` DATETIME(3) NOT NULL,',
    '  PRIMARY KEY (`id`)',
    ') DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
  ].join('\n'),
  [
    'CREATE TABLE `chirps` (',
    '  `id` INTEGER NOT NULL AUTO_INCREMENT,',
    '  `text` VARCHAR(255) NOT NULL,',
    '  `author_id` INTEGER NOT NULL,',
    '  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),',
    '  `updated_at` DATETIME(3) NOT NULL,',
    '  INDEX `chirps_author_id_index`(`author_id`),',
    '  PRIMARY KEY (`id`)',
    ') DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
  ].join('\n'),
  'ALTER TABLE `chirps` ADD CONSTRAINT `chirps_author_id_foreign` FOREIGN KEY (`author_id`) REFERENCES `authors`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE',
];

const POSTGRES_INIT_DDL: readonly string[] = [
  [
    'CREATE TABLE "authors" (',
    '  "id" SERIAL NOT NULL,',
    '  "username" VARCHAR(255) NOT NULL,',
    '  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,',
    '  "updated_at" TIMESTAMP(3) NOT NULL,',
    '  CONSTRAINT "authors_pkey" PRIMARY KEY ("id")',
    ')',
  ].join('\n'),
  [
    'CREATE TABLE "chirps" (',
    '  "id" SERIAL NOT NULL,',
    '  "text" VARCHAR(255) NOT NULL,',
    '  "author_id" INTEGER NOT NULL,',
    '  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,',
    '  "updated_at" TIMESTAMP(3) NOT NULL,',
    '  CONSTRAINT "chirps_pkey" PRIMARY KEY ("id")',
    ')',
  ].join('\n'),
  'CREATE INDEX "chirps_author_id_index" ON "chirps"("author_id")',
  'ALTER TABLE "chirps" ADD CONSTRAINT "chirps_author_id_foreign" FOREIGN KEY ("author_id") REFERENCES "authors"("id") ON DELETE RESTRICT ON UPDATE CASCADE',
];

/** Apply DDL if tables are absent, then idempotently seed 10 authors and 200 chirps. */
export async function runStandaloneMigrateAndSeed(
  getHandle: () => Promise<ChirperDatabaseHandle>,
  provider: ChirperDbProvider,
): Promise<{ readonly authors: number; readonly chirps: number }> {
  const handle = await getHandle();
  try {
    const client = await handle.getClient();
    let initialized = false;
    try {
      await client.$queryRawUnsafe('SELECT 1 FROM authors LIMIT 1');
      initialized = true;
    } catch {
      initialized = false;
    }

    if (!initialized) {
      const statements = provider === 'mysql' ? MYSQL_INIT_DDL : POSTGRES_INIT_DDL;
      for (const sql of statements) {
        await client.$executeRawUnsafe(sql);
      }
    }

    const counts = await seedChirperFixtures(client, provider);
    console.log(`Ready (${provider}): ${counts.authors} authors, ${counts.chirps} chirps.`);
    return counts;
  } finally {
    await handle.disconnect();
  }
}
