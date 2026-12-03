import type { ChirpDto, ChirpPageDto } from './contracts/chirps.ts';
import type { ChirperPrisma8Client } from './prisma/db.ts';

export const CHIRPER_PAGE_SIZE = 50;

interface ChirpWithAuthorRow {
  readonly id: number;
  readonly text: string;
  readonly authorId: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly author: {
    readonly id: number;
    readonly username: string;
    readonly createdAt: Date;
    readonly updatedAt: Date;
  };
}

function serializeChirp(chirp: ChirpWithAuthorRow): ChirpDto {
  return {
    id: chirp.id,
    text: chirp.text,
    author_id: chirp.authorId,
    created_at: chirp.createdAt.toISOString(),
    updated_at: chirp.updatedAt.toISOString(),
    author: {
      id: chirp.author.id,
      username: chirp.author.username,
      created_at: chirp.author.createdAt.toISOString(),
      updated_at: chirp.author.updatedAt.toISOString(),
    },
  };
}

export interface ChirpsRepository {
  list(page?: number): Promise<ChirpPageDto | null>;
  detail(id: number): Promise<ChirpDto | null>;
}

export function createPrisma8ChirpsRepository(db: ChirperPrisma8Client): ChirpsRepository {
  return {
    async list(page = 1): Promise<ChirpPageDto | null> {
      const skip = (page - 1) * CHIRPER_PAGE_SIZE;
      const [agg, rows] = await Promise.all([
        db.orm.public.Chirp.aggregate((a) => ({ count: a.count() })),
        db.orm.public.Chirp
          .include('author')
          .orderBy((c) => c.id.desc())
          .offset(skip)
          .limit(CHIRPER_PAGE_SIZE)
          .all(),
      ]);

      const total = Number(agg.count);
      const lastPage = Math.max(1, Math.ceil(total / CHIRPER_PAGE_SIZE));
      if (page < 1 || page > lastPage) return null;

      return {
        count: total,
        next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
        previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
        results: rows.map(serializeChirp),
      };
    },

    async detail(id: number): Promise<ChirpDto | null> {
      const chirp = await db.orm.public.Chirp
        .where({ id })
        .include('author')
        .first();
      return chirp ? serializeChirp(chirp) : null;
    },
  };
}
