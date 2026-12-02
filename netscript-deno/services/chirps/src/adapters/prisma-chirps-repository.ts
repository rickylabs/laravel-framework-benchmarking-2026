/**
 * Prisma v7 repository adapter supporting both MySQL 8.4 and PostgreSQL 18.
 *
 * @module
 */

import type {
  ChirperDbClient,
  ChirperRelationLoadStrategy,
  ChirpWithAuthorRow,
} from '@netscript-deno/database';
import type { ChirpsRepository } from '../application/chirps.ts';

/** Options for the Prisma Chirper repository adapter. */
export interface PrismaChirpsRepositoryOptions {
  /** Override Prisma relation loading strategy ('join' vs 'query'). */
  readonly relationLoadStrategy?: ChirperRelationLoadStrategy;
}

/** Resolve relationLoadStrategy from explicit option or PRISMA_RELATION_LOAD_STRATEGY env var. */
export function resolveRelationLoadStrategy(
  explicit?: ChirperRelationLoadStrategy,
): ChirperRelationLoadStrategy {
  if (explicit) return explicit;
  const raw = Deno.env.get('PRISMA_RELATION_LOAD_STRATEGY')?.trim().toLowerCase();
  return raw === 'query' ? 'query' : 'join';
}

/** Create a Prisma-backed ChirpsRepository over MySQL or PostgreSQL. */
export function createPrismaChirpsRepository(
  db: ChirperDbClient,
  options: PrismaChirpsRepositoryOptions = {},
): ChirpsRepository {
  const strategy = resolveRelationLoadStrategy(options.relationLoadStrategy);
  const strategyOption = strategy === 'join' ? { relationLoadStrategy: 'join' as const } : {};

  return {
    async findPage(
      page: number,
      pageSize: number,
    ): Promise<{ readonly total: number; readonly rows: readonly ChirpWithAuthorRow[] }> {
      const skip = (page - 1) * pageSize;
      const [total, rows] = await Promise.all([
        db.chirp.count(),
        db.chirp.findMany({
          take: pageSize,
          skip,
          orderBy: { id: 'desc' },
          include: { author: true },
          ...strategyOption,
        }),
      ]);
      return { total, rows };
    },

    findById(id: number): Promise<ChirpWithAuthorRow | null> {
      return db.chirp.findUnique({
        where: { id },
        include: { author: true },
        ...strategyOption,
      });
    },
  };
}
