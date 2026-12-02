/**
 * Zero-downtime online v1 -> v2 `chirps.tags` column detection without breaking
 * v1 Prisma queries prior to `migrate-v2`.
 *
 * @module
 */

import type { EnterprisePrismaClient } from './client.ts';

export class SchemaTagsDetector {
  #hasTags = false;
  #lastCheckedMs = 0;
  readonly #refreshIntervalMs = 250;

  async hasTagsColumn(prisma: EnterprisePrismaClient, force = false): Promise<boolean> {
    if (this.#hasTags) {
      return true;
    }
    const now = Date.now();
    if (!force && now - this.#lastCheckedMs < this.#refreshIntervalMs) {
      return false;
    }
    this.#lastCheckedMs = now;
    try {
      const rows = await prisma.$queryRawUnsafe<{ exists: boolean }[]>(
        `SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'chirps' AND column_name = 'tags'
        ) AS "exists"`,
      );
      if (rows[0]?.exists) {
        this.#hasTags = true;
      }
    } catch {
      // Fall back to v1 shape cleanly if schema inspection fails transiently.
    }
    return this.#hasTags;
  }

  async fetchTagsByIds(
    prisma: EnterprisePrismaClient,
    ids: readonly number[],
  ): Promise<Map<number, string | null>> {
    const out = new Map<number, string | null>();
    if (ids.length === 0) return out;
    const enabled = await this.hasTagsColumn(prisma);
    if (!enabled) return out;

    const rows = await prisma.$queryRawUnsafe<{ id: number; tags: string | null }[]>(
      `SELECT "id", "tags" FROM "chirps" WHERE "id" = ANY($1::int[])`,
      [...ids],
    );
    for (const row of rows) {
      out.set(row.id, row.tags ?? null);
    }
    return out;
  }
}
