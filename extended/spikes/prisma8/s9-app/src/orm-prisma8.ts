import type { S9Prisma8Client } from './prisma/db.ts';
import {
  type BulkMode,
  type ChirpDto,
  deterministicAttributes,
  type JsonbResult,
  type LockResult,
  normalizeAttributes,
  normalizeIsoTimestamp,
  type PageResult,
  type S9Repository,
  SEED_AUTHOR_COUNT,
} from './types.ts';

interface ChirpWithAuthorRow {
  readonly id: number;
  readonly text: string;
  readonly authorId: number;
  readonly attributes: unknown;
  readonly counter: number;
  readonly createdAt: Date;
  readonly author: {
    readonly id: number;
    readonly username: string;
  };
}

function mapChirp(row: ChirpWithAuthorRow): ChirpDto {
  return {
    id: row.id,
    text: row.text,
    author_id: row.authorId,
    attributes: normalizeAttributes(row.attributes),
    counter: row.counter,
    created_at: normalizeIsoTimestamp(row.createdAt),
    author: {
      id: row.author.id,
      username: row.author.username,
    },
  };
}

let bulkSeq = 0;

export function createPrisma8Repository(
  db: S9Prisma8Client,
  bulkMode: BulkMode = 'createAndCount',
): S9Repository {
  return {
    async getPk(id: number): Promise<ChirpDto | null> {
      const row = await db.orm.public.Chirp
        .where({ id })
        .include('author')
        .first();
      return row ? mapChirp(row) : null;
    },

    async getPage(page: number, perPage = 50): Promise<PageResult> {
      const [agg, rows] = await Promise.all([
        db.orm.public.Chirp.aggregate((a) => ({ count: a.count() })),
        db.orm.public.Chirp
          .include('author')
          .orderBy((c) => c.id.desc())
          .offset((page - 1) * perPage)
          .limit(perPage)
          .all(),
      ]);
      return {
        items: rows.map(mapChirp),
        count: Number(agg.count),
        page,
      };
    },

    async bulkInsert(count: number): Promise<number> {
      if (bulkMode === 'sqlInsert') {
        const rows = Array.from({ length: count }, (_v, idx) => {
          const seq = ++bulkSeq;
          const attrs = deterministicAttributes(seq, 'bulk');
          return {
            text: `Bulk chirp ${seq}`,
            author_id: (idx % SEED_AUTHOR_COUNT) + 1,
            attributes: {
              category: attrs.category,
              priority: attrs.priority,
              tags: [...attrs.tags],
            },
            counter: 0,
          };
        });
        await db.transaction(async (tx) => {
          await tx.execute(tx.sql.public.chirps.insert(rows).build());
        });
        return count;
      }

      const rows = Array.from({ length: count }, (_v, idx) => {
        const seq = ++bulkSeq;
        const attrs = deterministicAttributes(seq, 'bulk');
        return {
          text: `Bulk chirp ${seq}`,
          authorId: (idx % SEED_AUTHOR_COUNT) + 1,
          attributes: {
            category: attrs.category,
            priority: attrs.priority,
            tags: [...attrs.tags],
          },
          counter: 0,
        };
      });

      if (bulkMode === 'createAll') {
        const inserted = await db.transaction(async (tx) => {
          return await tx.orm.public.Chirp.createAll(rows);
        });
        return inserted.length;
      }

      const affected = await db.transaction(async (tx) => {
        return await tx.orm.public.Chirp.createAndCount(rows);
      });
      return Number(affected);
    },

    async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
      const filterJson = JSON.stringify({ category });
      const rows = await db.orm.public.Chirp
        .where((c, { fns }) =>
          fns.raw`${c.attributes} @> ${filterJson}::jsonb AND (${c.attributes}->>'priority')::int >= ${minPriority}`
            .returns('pg/bool@1')
        )
        .include('author')
        .orderBy((c) => c.id.desc())
        .limit(limit)
        .all();
      const items = rows.map(mapChirp);
      return { items, count: items.length };
    },

    async lockIncrement(id: number): Promise<LockResult | null> {
      return await db.transaction(async (tx) => {
        const locked = await tx.orm.public.Chirp.where({ id }).forUpdate().first();
        if (!locked) return null;
        const updated = await tx.orm.public.Chirp
          .where({ id })
          .select('id', 'counter')
          .update({ counter: locked.counter + 1 });
        return updated ? { id: updated.id, counter: updated.counter } : null;
      });
    },

    async close(): Promise<void> {
      await db.close();
    },
  };
}
