/**
 * Chirper application use-cases and repository port.
 *
 * @module
 */

import type { ChirpDto, ChirpPageDto } from '@netscript-deno/contracts';
import type { ChirpWithAuthorRow } from '@netscript-deno/database';
import { buildChirpPage, CHIRPER_PAGE_SIZE, serializeChirp } from '../domain/chirps.ts';

/** Read port for Chirper feed and detail queries. */
export interface ChirpsRepository {
  findPage(
    page: number,
    pageSize: number,
  ): Promise<{ readonly total: number; readonly rows: readonly ChirpWithAuthorRow[] }>;
  findById(id: number): Promise<ChirpWithAuthorRow | null>;
}

/** Create Chirper read use-cases backed by a repository port. */
export function createChirpsApplication(repository: ChirpsRepository) {
  return {
    async list(page = 1): Promise<ChirpPageDto | null> {
      const { total, rows } = await repository.findPage(page, CHIRPER_PAGE_SIZE);
      return buildChirpPage(total, page, rows, CHIRPER_PAGE_SIZE);
    },

    async detail(id: number): Promise<ChirpDto | null> {
      const chirp = await repository.findById(id);
      return chirp ? serializeChirp(chirp) : null;
    },
  };
}

export type ChirpsApplication = ReturnType<typeof createChirpsApplication>;
