/**
 * MikroORM v7 Track S9 repository implementing BOTH modes:
 *   - Mode A (`uow`): Standard Unit-of-Work (`em.fork()`, `findOne`, `findAndCount`, `insertMany`, `LockMode.PESSIMISTIC_WRITE` + `flush()`).
 *   - Mode B (`lean`): `disableIdentityMap` + QueryBuilder (`em.qb()`, `execute(..., false)` raw POJO rows).
 */

import { LockMode } from '@mikro-orm/core';
import type { SqlMikroOrmInstance } from './orm-factory.ts';
import { type AuthorS9Entity, type ChirpS9Entity, getS9Entities } from './entities.s9.ts';
import {
  type ChirpDto,
  type DbEngine,
  deterministicAttributes,
  type JsonbResult,
  type LockResult,
  type MikroOrmMode,
  normalizeAttributes,
  normalizeIsoTimestamp,
  type PageResult,
  type S9Repository,
  SEED_AUTHOR_COUNT,
} from './types.ts';

interface LeanJoinedRow {
  readonly id: number;
  readonly text: string;
  readonly author_id?: number;
  readonly attributes: unknown;
  readonly counter: number;
  readonly created_at: Date | string;
  readonly author_ref_id: number;
  readonly author_username: string;
}

function mapEntityChirp(row: ChirpS9Entity): ChirpDto {
  const author = row.author as AuthorS9Entity;
  return {
    id: Number(row.id),
    text: row.text,
    author_id: Number(author.id),
    attributes: normalizeAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: normalizeIsoTimestamp(row.createdAt),
    author: {
      id: Number(author.id),
      username: author.username,
    },
  };
}

function mapLeanRow(row: LeanJoinedRow): ChirpDto {
  const authorId = Number(row.author_id ?? row.author_ref_id);
  return {
    id: Number(row.id),
    text: row.text,
    author_id: authorId,
    attributes: normalizeAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: normalizeIsoTimestamp(row.created_at),
    author: {
      id: Number(row.author_ref_id),
      username: row.author_username,
    },
  };
}

let bulkSeq = 0;

export function createMikroOrmS9Repository(
  engine: DbEngine,
  ormMode: MikroOrmMode,
  orm: SqlMikroOrmInstance,
): S9Repository {
  const [, Chirp] = getS9Entities(engine);

  if (ormMode === 'lean') {
    return {
      async getPk(id: number): Promise<ChirpDto | null> {
        const em = orm.em.fork();
        const row = await em
          .qb(Chirp, 'c')
          .innerJoin('c.author', 'a')
          .select([
            'c.id',
            'c.text',
            'c.attributes',
            'c.counter',
            'c.createdAt',
            'a.id as author_ref_id',
            'a.username as author_username',
          ])
          .where({ id })
          .execute<LeanJoinedRow | undefined>('get', false);
        return row ? mapLeanRow(row) : null;
      },

      async getPage(page: number, perPage = 50): Promise<PageResult> {
        const em = orm.em.fork();
        const offset = (page - 1) * perPage;
        const [count, rows] = await Promise.all([
          em.qb(Chirp).getCount(),
          em
            .qb(Chirp, 'c')
            .innerJoin('c.author', 'a')
            .select([
              'c.id',
              'c.text',
              'c.attributes',
              'c.counter',
              'c.createdAt',
              'a.id as author_ref_id',
              'a.username as author_username',
            ])
            .orderBy({ id: 'desc' })
            .limit(perPage, offset)
            .execute<LeanJoinedRow[]>('all', false),
        ]);
        return {
          items: rows.map(mapLeanRow),
          count: Number(count),
          page,
        };
      },

      async bulkInsert(count: number): Promise<number> {
        const rows = Array.from({ length: count }, (_v, idx) => {
          const seq = ++bulkSeq;
          return {
            text: `Bulk chirp ${seq}`,
            author: ((idx % SEED_AUTHOR_COUNT) + 1) as unknown as AuthorS9Entity,
            attributes: deterministicAttributes(seq, 'bulk'),
            counter: 0,
          };
        });
        const em = orm.em.fork();
        await em.transactional(async (tx) => {
          await tx.qb(Chirp).insert(rows).execute('run');
        });
        return count;
      },

      async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
        const em = orm.em.fork();
        const rows = await em
          .qb(Chirp, 'c')
          .innerJoin('c.author', 'a')
          .select([
            'c.id',
            'c.text',
            'c.attributes',
            'c.counter',
            'c.createdAt',
            'a.id as author_ref_id',
            'a.username as author_username',
          ])
          .where({
            attributes: {
              category,
              priority: { $gte: minPriority },
            },
          })
          .orderBy({ id: 'desc' })
          .limit(limit)
          .execute<LeanJoinedRow[]>('all', false);
        const items = rows.map(mapLeanRow);
        return { items, count: items.length };
      },

      async lockIncrement(id: number): Promise<LockResult | null> {
        const em = orm.em.fork();
        return await em.transactional(async (tx) => {
          const locked = await tx
            .qb(Chirp, 'c')
            .select(['c.id', 'c.counter'])
            .where({ id })
            .setLockMode(LockMode.PESSIMISTIC_WRITE)
            .execute<{ id: number; counter: number } | undefined>('get', false);
          if (!locked) return null;
          const nextCounter = Number(locked.counter) + 1;
          await tx.qb(Chirp).update({ counter: nextCounter }).where({ id }).execute('run');
          return { id: Number(locked.id), counter: nextCounter };
        });
      },

      async close(): Promise<void> {
        await orm.close(true);
      },
    };
  }

  // Mode A: Standard Unit-of-Work (`em.fork()`, `findOne`, `findAndCount`, `insertMany`, `LockMode.PESSIMISTIC_WRITE`)
  return {
    async getPk(id: number): Promise<ChirpDto | null> {
      const em = orm.em.fork();
      const row = await em.findOne(Chirp, { id }, { populate: ['author'] });
      return row ? mapEntityChirp(row) : null;
    },

    async getPage(page: number, perPage = 50): Promise<PageResult> {
      const em = orm.em.fork();
      const [rows, count] = await em.findAndCount(
        Chirp,
        {},
        {
          populate: ['author'],
          orderBy: { id: 'desc' },
          limit: perPage,
          offset: (page - 1) * perPage,
        },
      );
      return {
        items: rows.map(mapEntityChirp),
        count: Number(count),
        page,
      };
    },

    async bulkInsert(count: number): Promise<number> {
      const rows = Array.from({ length: count }, (_v, idx) => {
        const seq = ++bulkSeq;
        return {
          text: `Bulk chirp ${seq}`,
          author: ((idx % SEED_AUTHOR_COUNT) + 1) as unknown as AuthorS9Entity,
          attributes: deterministicAttributes(seq, 'bulk'),
          counter: 0,
        };
      });
      const em = orm.em.fork();
      await em.transactional(async (tx) => {
        await tx.insertMany(Chirp, rows);
      });
      return count;
    },

    async findJsonb(category: string, minPriority: number, limit = 50): Promise<JsonbResult> {
      const em = orm.em.fork();
      const rows = await em.find(
        Chirp,
        {
          attributes: {
            category,
            priority: { $gte: minPriority },
          },
        },
        {
          populate: ['author'],
          orderBy: { id: 'desc' },
          limit,
        },
      );
      const items = rows.map(mapEntityChirp);
      return { items, count: items.length };
    },

    async lockIncrement(id: number): Promise<LockResult | null> {
      const em = orm.em.fork();
      return await em.transactional(async (tx) => {
        const chirp = await tx.findOne(
          Chirp,
          { id },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        );
        if (!chirp) return null;
        chirp.counter = Number(chirp.counter) + 1;
        await tx.flush();
        return { id: Number(chirp.id), counter: Number(chirp.counter) };
      });
    },

    async close(): Promise<void> {
      await orm.close(true);
    },
  };
}
