/**
 * Idempotent v1 DDL + canonical fixture seeding (`migrate`) and zero-downtime
 * online v2 schema migration (`migrate-v2`: `ALTER TABLE chirps ADD COLUMN IF NOT EXISTS tags TEXT`).
 *
 * @module
 */

import { createEnterprisePrisma } from './client.ts';

const AUTHOR_COUNT = 10;
const CHIRP_COUNT = 200;
const SEED_TIMESTAMP = new Date('2026-01-01T00:00:00.000Z');

const V1_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "authors" (
    "id" SERIAL PRIMARY KEY,
    "username" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "chirps" (
    "id" SERIAL PRIMARY KEY,
    "text" VARCHAR(255) NOT NULL,
    "status" VARCHAR(32) NOT NULL DEFAULT 'published',
    "author_id" INTEGER NOT NULL REFERENCES "authors"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS "chirps_author_id_index" ON "chirps" ("author_id")`,
  `CREATE INDEX IF NOT EXISTS "chirps_status_id_desc_idx" ON "chirps" ("status", "id" DESC)`,
  `CREATE TABLE IF NOT EXISTS "idempotency_records" (
    "principal" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "chirp_id" INTEGER NOT NULL,
    "response_json" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("principal", "idempotency_key")
  )`,
  `CREATE TABLE IF NOT EXISTS "netscript_command_outbox" (
    "id" TEXT PRIMARY KEY,
    "execution_id" TEXT NOT NULL,
    "command_name" TEXT NOT NULL,
    "command_version" INTEGER NOT NULL,
    "destination" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "payload_json" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "correlation_id" TEXT NOT NULL,
    "traceparent" TEXT,
    "tracestate" TEXT,
    "available_at" TIMESTAMPTZ(3) NOT NULL,
    "attempt_count" INTEGER NOT NULL DEFAULT 0 CHECK ("attempt_count" >= 0),
    "claim_token" TEXT,
    "claim_until" TIMESTAMPTZ(3),
    "published_at" TIMESTAMPTZ(3),
    "terminal_at" TIMESTAMPTZ(3),
    "last_failure" TEXT,
    "acceptance_identity" VARCHAR(256),
    "accepted_at" TIMESTAMPTZ(3),
    CONSTRAINT "command_outbox_acceptance" CHECK (("acceptance_identity" IS NULL) = ("accepted_at" IS NULL)),
    CONSTRAINT "command_outbox_lease" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS "command_outbox_due" ON "netscript_command_outbox" ("available_at")`,
  `CREATE TABLE IF NOT EXISTS "audit_log" (
    "id" SERIAL PRIMARY KEY,
    "chirp_id" INTEGER NOT NULL UNIQUE,
    "status" TEXT NOT NULL DEFAULT 'processed',
    "trace_id" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "dead_letter_jobs" (
    "id" TEXT PRIMARY KEY,
    "chirp_id" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL,
    "last_error" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'dead_letter',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "stream_events" (
    "seq" BIGSERIAL PRIMARY KEY,
    "chirp_id" INTEGER NOT NULL,
    "event_type" TEXT NOT NULL DEFAULT 'chirp.created',
    "payload" TEXT NOT NULL,
    "txid" xid8 NOT NULL DEFAULT pg_current_xact_id(),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `ALTER TABLE "stream_events" ADD COLUMN IF NOT EXISTS "txid" xid8 NOT NULL DEFAULT pg_current_xact_id()`,
  `CREATE INDEX IF NOT EXISTS "stream_events_chirp_idx" ON "stream_events" ("chirp_id")`,
  `CREATE TABLE IF NOT EXISTS "revoked_tokens" (
    "token_hash" VARCHAR(64) PRIMARY KEY,
    "revoked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "workflow_runs" (
    "id" TEXT PRIMARY KEY,
    "state" TEXT NOT NULL,
    "chirp_id" INTEGER,
    "steps_json" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
];

export async function runMigrateV1(databaseUrl: string): Promise<void> {
  const prisma = createEnterprisePrisma(databaseUrl, 2);
  try {
    for (const stmt of V1_DDL_STATEMENTS) {
      await prisma.$executeRawUnsafe(stmt);
    }

    await prisma.$transaction(async (tx) => {
      for (let id = 1; id <= AUTHOR_COUNT; id++) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "authors" ("id", "username", "created_at", "updated_at")
           VALUES ($1, $2, $3, $3)
           ON CONFLICT ("id") DO UPDATE SET "username" = EXCLUDED."username"`,
          id,
          `author${id}`,
          SEED_TIMESTAMP,
        );
      }
      for (let id = 1; id <= CHIRP_COUNT; id++) {
        const authorId = ((id - 1) % AUTHOR_COUNT) + 1;
        await tx.$executeRawUnsafe(
          `INSERT INTO "chirps" ("id", "text", "status", "author_id", "created_at", "updated_at")
           VALUES ($1, $2, 'published', $3, $4, $4)
           ON CONFLICT ("id") DO UPDATE SET "text" = EXCLUDED."text", "author_id" = EXCLUDED."author_id"`,
          id,
          `Chirp ${id}`,
          authorId,
          SEED_TIMESTAMP,
        );
      }
      await tx.$executeRawUnsafe(
        `SELECT setval(pg_get_serial_sequence('authors', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "authors"), 1), $1))`,
        AUTHOR_COUNT,
      );
      await tx.$executeRawUnsafe(
        `SELECT setval(pg_get_serial_sequence('chirps', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "chirps"), 1), $1))`,
        CHIRP_COUNT,
      );
    });

    const [authors, chirps] = await Promise.all([
      prisma.author.count(),
      prisma.chirp.count(),
    ]);
    console.log(`Ready (postgres): ${authors} authors, ${chirps} chirps.`);
  } finally {
    await prisma.$disconnect();
  }
}

export async function runMigrateV2(databaseUrl: string): Promise<void> {
  const prisma = createEnterprisePrisma(databaseUrl, 1);
  const maxAttempts = 10;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2000ms'`);
          await tx.$executeRawUnsafe(
            `ALTER TABLE "chirps" ADD COLUMN IF NOT EXISTS "tags" TEXT`,
          );
        });
        console.log('Migrated v2 schema (chirps.tags).');
        return;
      } catch (err) {
        if (attempt === maxAttempts) {
          throw err;
        }
        console.warn(`migrate-v2 lock retry ${attempt}/${maxAttempts}:`, err);
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}
