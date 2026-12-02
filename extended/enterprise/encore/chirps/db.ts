import { SQLDatabase } from "encore.dev/storage/sqldb";
import { isTokenRevokedInRedis, markTokenRevokedInRedis } from "../shared/redis.js";
import type { ChirpDTO } from "../shared/types.js";

export const db = new SQLDatabase("chirper", {
  migrations: "./migrations",
});

export interface ChirpJoinRow {
  id: number | bigint;
  text: string;
  author_id: number | bigint;
  created_at: Date | string;
  updated_at: Date | string;
  tags: string | null;
  author_username: string;
}

let tagsColumnKnown = false;
let lastTagsCheckAt = 0;

export async function hasTagsColumn(forceRefresh = false): Promise<boolean> {
  if (tagsColumnKnown) {
    return true;
  }
  const now = Date.now();
  if (!forceRefresh && now - lastTagsCheckAt < 1000) {
    return false;
  }
  lastTagsCheckAt = now;
  const row = await db.queryRow<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'chirps'
        AND column_name = 'tags'
    ) AS exists
  `;
  if (row?.exists) {
    tagsColumnKnown = true;
    return true;
  }
  return false;
}

export function toIsoTimestamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
    return value;
  }
  return new Date(0).toISOString();
}

export function mapChirpRow(row: ChirpJoinRow): ChirpDTO {
  const authorId = Number(row.author_id);
  return {
    id: Number(row.id),
    text: row.text,
    author_id: authorId,
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at),
    tags: row.tags ?? null,
    author: {
      id: authorId,
      username: row.author_username,
    },
  };
}

const revokedMemorySet = new Set<string>();

export function cacheRevokedTokenLocally(tokenHash: string): void {
  revokedMemorySet.add(tokenHash);
}

export async function loadRevokedTokensIntoMemory(): Promise<void> {
  try {
    const rows = await db.queryAll<{ token_hash: string }>`
      SELECT token_hash FROM revoked_tokens
    `;
    for (const r of rows) {
      revokedMemorySet.add(r.token_hash);
    }
  } catch {
    // Table may not exist yet during non-runtime CLI invocations.
  }
}

export async function isTokenRevoked(tokenHash: string): Promise<boolean> {
  if (revokedMemorySet.has(tokenHash)) {
    return true;
  }
  const redisState = await isTokenRevokedInRedis(tokenHash);
  if (redisState === "revoked") {
    revokedMemorySet.add(tokenHash);
    return true;
  }
  if (redisState === "active") {
    return false;
  }
  const row = await db.queryRow<{ found: number }>`
    SELECT 1 AS found FROM revoked_tokens WHERE token_hash = ${tokenHash} LIMIT 1
  `.catch(() => null);
  if (row?.found === 1) {
    revokedMemorySet.add(tokenHash);
    return true;
  }
  return false;
}

export async function persistTokenRevocation(tokenHash: string): Promise<void> {
  revokedMemorySet.add(tokenHash);
  await db.exec`
    INSERT INTO revoked_tokens (token_hash)
    VALUES (${tokenHash})
    ON CONFLICT (token_hash) DO NOTHING
  `;
  await markTokenRevokedInRedis(tokenHash);
}
