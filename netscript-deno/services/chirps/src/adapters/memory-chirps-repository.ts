/**
 * In-memory ChirpsRepository fixture adapter for isolated unit and service tests.
 *
 * @module
 */

import type { AuthorRow, ChirpWithAuthorRow } from '@netscript-deno/database';
import type { ChirpsRepository } from '../application/chirps.ts';

const FIXTURE_TIMESTAMP = new Date('2026-01-01T00:00:00.000Z');

/** Build the deterministic 10-author, 200-chirp dataset in memory. */
export function createMemoryChirpsRepository(): ChirpsRepository {
  const authors = new Map<number, AuthorRow>();
  for (let id = 1; id <= 10; id++) {
    authors.set(id, {
      id,
      username: `author${id}`,
      created_at: FIXTURE_TIMESTAMP,
      updated_at: FIXTURE_TIMESTAMP,
    });
  }

  const chirpsDesc: ChirpWithAuthorRow[] = [];
  const byId = new Map<number, ChirpWithAuthorRow>();
  for (let id = 200; id >= 1; id--) {
    const authorId = ((id - 1) % 10) + 1;
    const row: ChirpWithAuthorRow = {
      id,
      text: `Chirp ${id}`,
      author_id: authorId,
      created_at: FIXTURE_TIMESTAMP,
      updated_at: FIXTURE_TIMESTAMP,
      author: authors.get(authorId)!,
    };
    chirpsDesc.push(row);
    byId.set(id, row);
  }

  return {
    findPage(page: number, pageSize: number) {
      const start = Math.max(0, (page - 1) * pageSize);
      return Promise.resolve({
        total: chirpsDesc.length,
        rows: chirpsDesc.slice(start, start + pageSize),
      });
    },

    findById(id: number) {
      return Promise.resolve(byId.get(id) ?? null);
    },
  };
}
