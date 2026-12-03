/**
 * MikroORM v7 Phase C Chirper repository implementing BOTH UoW (`em.fork()`) and Lean (`em.qb()`) modes.
 */

import { ChirpChirper, type ChirpChirperEntity } from './entities.chirper.ts';
import type { SqlMikroOrmInstance } from './orm-factory.ts';
import {
  type ChirperChirpDto,
  type ChirperPageDto,
  type ChirperRepository,
  type MikroOrmMode,
  normalizeIsoTimestamp,
} from './types.ts';

interface LeanChirperRow {
  readonly id: number;
  readonly text: string;
  readonly author_id?: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly author_ref_id: number;
  readonly author_username: string;
  readonly author_created_at: Date | string;
  readonly author_updated_at: Date | string;
}

function mapEntityChirper(row: ChirpChirperEntity): ChirperChirpDto {
  return {
    id: Number(row.id),
    text: row.text,
    author_id: Number(row.author.id),
    created_at: normalizeIsoTimestamp(row.createdAt),
    updated_at: normalizeIsoTimestamp(row.updatedAt),
    author: {
      id: Number(row.author.id),
      username: row.author.username,
      created_at: normalizeIsoTimestamp(row.author.createdAt),
      updated_at: normalizeIsoTimestamp(row.author.updatedAt),
    },
  };
}

function mapLeanChirper(row: LeanChirperRow): ChirperChirpDto {
  const authorId = Number(row.author_id ?? row.author_ref_id);
  return {
    id: Number(row.id),
    text: row.text,
    author_id: authorId,
    created_at: normalizeIsoTimestamp(row.created_at),
    updated_at: normalizeIsoTimestamp(row.updated_at),
    author: {
      id: Number(row.author_ref_id),
      username: row.author_username,
      created_at: normalizeIsoTimestamp(row.author_created_at),
      updated_at: normalizeIsoTimestamp(row.author_updated_at),
    },
  };
}

function buildPageEnvelope(
  total: number,
  page: number,
  pageSize: number,
  results: readonly ChirperChirpDto[],
): ChirperPageDto | null {
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  if (page < 1 || page > lastPage) return null;
  return {
    count: total,
    next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
    previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
    results,
  };
}

export function createMikroOrmChirperRepository(
  ormMode: MikroOrmMode,
  orm: SqlMikroOrmInstance,
): ChirperRepository {
  if (ormMode === 'lean') {
    return {
      async findPage(page: number, pageSize: number): Promise<ChirperPageDto | null> {
        const em = orm.em.fork();
        const offset = (page - 1) * pageSize;
        const [total, rows] = await Promise.all([
          em.qb(ChirpChirper).getCount(),
          em
            .qb(ChirpChirper, 'c')
            .innerJoin('c.author', 'a')
            .select([
              'c.id',
              'c.text',
              'c.createdAt',
              'c.updatedAt',
              'a.id as author_ref_id',
              'a.username as author_username',
              'a.createdAt as author_created_at',
              'a.updatedAt as author_updated_at',
            ])
            .orderBy({ id: 'desc' })
            .limit(pageSize, offset)
            .execute<LeanChirperRow[]>('all', false),
        ]);
        return buildPageEnvelope(Number(total), page, pageSize, rows.map(mapLeanChirper));
      },

      async findById(id: number): Promise<ChirperChirpDto | null> {
        const em = orm.em.fork();
        const row = await em
          .qb(ChirpChirper, 'c')
          .innerJoin('c.author', 'a')
          .select([
            'c.id',
            'c.text',
            'c.createdAt',
            'c.updatedAt',
            'a.id as author_ref_id',
            'a.username as author_username',
            'a.createdAt as author_created_at',
            'a.updatedAt as author_updated_at',
          ])
          .where({ id })
          .execute<LeanChirperRow | undefined>('get', false);
        return row ? mapLeanChirper(row) : null;
      },

      async close(): Promise<void> {
        await orm.close(true);
      },
    };
  }

  return {
    async findPage(page: number, pageSize: number): Promise<ChirperPageDto | null> {
      const em = orm.em.fork();
      const [rows, total] = await em.findAndCount(
        ChirpChirper,
        {},
        {
          populate: ['author'],
          orderBy: { id: 'desc' },
          limit: pageSize,
          offset: (page - 1) * pageSize,
        },
      );
      return buildPageEnvelope(Number(total), page, pageSize, rows.map(mapEntityChirper));
    },

    async findById(id: number): Promise<ChirperChirpDto | null> {
      const em = orm.em.fork();
      const row = await em.findOne(ChirpChirper, { id }, { populate: ['author'] });
      return row ? mapEntityChirper(row) : null;
    },

    async close(): Promise<void> {
      await orm.close(true);
    },
  };
}
