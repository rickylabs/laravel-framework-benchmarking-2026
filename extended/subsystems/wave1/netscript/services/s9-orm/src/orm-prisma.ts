/**
 * Prisma 7 repository implementation using `relationLoadStrategy: 'join'`,
 * `createMany` bulk transactions, native JSON filters, and row-locked counter updates.
 */

import {
  type ChirpDto,
  type DbEngine,
  deterministicAttributes,
  type JsonbResult,
  type LockResult,
  normalizeAttributes,
  normalizeIsoTimestamp,
  type PageResult,
  type PrismaChirpRecord,
  type S9PrismaClient,
  type S9Repository,
  SEED_AUTHOR_COUNT,
} from './types.ts';

function mapPrismaChirp(row: PrismaChirpRecord): ChirpDto {
  return {
    id: Number(row.id),
    text: row.text,
    author_id: Number(row.author_id),
    attributes: normalizeAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: normalizeIsoTimestamp(row.created_at),
    author: {
      id: Number(row.author.id),
      username: row.author.username,
    },
  };
}

function buildJsonFilter(
  engine: DbEngine,
  category: string,
  minPriority: number,
): Record<string, unknown> {
  if (engine === 'mysql') {
    return {
      AND: [
        { attributes: { path: '$.category', equals: category } },
        { attributes: { path: '$.priority', gte: minPriority } },
      ],
    };
  }
  return {
    AND: [
      { attributes: { path: ['category'], equals: category } },
      { attributes: { path: ['priority'], gte: minPriority } },
    ],
  };
}

let prismaBulkSeq = 0;

export function createPrismaRepository(
  engine: DbEngine,
  prisma: S9PrismaClient,
): S9Repository {
  return {
    async getPk(id: number): Promise<ChirpDto | null> {
      const row = await prisma.chirp.findUnique({
        where: { id },
        relationLoadStrategy: 'join',
        include: { author: true },
      });
      return row ? mapPrismaChirp(row) : null;
    },

    async getPage(page: number, perPage = 50): Promise<PageResult> {
      const [count, rows] = await Promise.all([
        prisma.chirp.count(),
        prisma.chirp.findMany({
          relationLoadStrategy: 'join',
          include: { author: true },
          orderBy: { id: 'desc' },
          skip: (page - 1) * perPage,
          take: perPage,
        }),
      ]);
      return {
        items: rows.map(mapPrismaChirp),
        count: Number(count),
        page,
      };
    },

    async bulkInsert(count: number): Promise<number> {
      const rows = Array.from({ length: count }, (_v, idx) => {
        const seq = ++prismaBulkSeq;
        return {
          text: `Bulk chirp ${seq}`,
          author_id: (idx % SEED_AUTHOR_COUNT) + 1,
          attributes: deterministicAttributes(seq, 'bulk') as Record<string, unknown>,
          counter: 0,
        };
      });
      await prisma.$transaction(
        async (tx) => {
          await tx.chirp.createMany({ data: rows });
        },
        { maxWait: 5000, timeout: 15000 },
      );
      return count;
    },

    async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
      const rows = await prisma.chirp.findMany({
        where: buildJsonFilter(engine, category, minPriority),
        relationLoadStrategy: 'join',
        include: { author: true },
        orderBy: { id: 'desc' },
        take: limit,
      });
      const items = rows.map(mapPrismaChirp);
      return { items, count: items.length };
    },

    async lockIncrement(id: number): Promise<LockResult | null> {
      return await prisma.$transaction(
        async (tx) => {
          const sql = engine === 'postgres'
            ? 'SELECT "id", "counter" FROM "chirps" WHERE "id" = $1 FOR UPDATE'
            : 'SELECT id, counter FROM chirps WHERE id = ? FOR UPDATE';
          const locked = await tx.$queryRawUnsafe<Array<{ id: number; counter: number | bigint }>>(
            sql,
            id,
          );
          if (locked.length === 0) return null;
          const updated = await tx.chirp.update({
            where: { id },
            data: { counter: { increment: 1 } },
            select: { id: true, counter: true },
          });
          return {
            id: Number(updated.id),
            counter: Number(updated.counter),
          };
        },
        { maxWait: 5000, timeout: 15000 },
      );
    },

    async close(): Promise<void> {
      await prisma.$disconnect();
    },
  };
}
