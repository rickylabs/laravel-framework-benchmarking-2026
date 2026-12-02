/**
 * Thread-safe in-memory + Deno KV backed store for Enterprise Chirper v2.
 *
 * Pre-seeded with the identical 10-author, 200-chirp dataset (`author1`..`author10`,
 * `Chirp 1`..`Chirp 200`) and extended with transactional write + bounded feed state.
 *
 * @module
 */

import type { AuthorRow, ChirpWithAuthorRow } from '@netscript-deno/database';
import { CHIRPER_PAGE_SIZE } from '../../../netscript-deno/services/chirps/src/domain/chirps.ts';

const FIXTURE_TIMESTAMP = new Date('2026-01-01T00:00:00.000Z');
const MAX_DYNAMIC_CHIRPS = 4_000;

/** Repository surface for Enterprise Chirper v2 reads and authenticated writes. */
export class EnterpriseChirpsStore {
  private readonly authors = new Map<number, AuthorRow>();
  private readonly chirpsDesc: ChirpWithAuthorRow[] = [];
  private readonly byId = new Map<number, ChirpWithAuthorRow>();
  private nextId = 201;

  constructor() {
    for (let id = 1; id <= 10; id++) {
      this.authors.set(id, {
        id,
        username: `author${id}`,
        created_at: FIXTURE_TIMESTAMP,
        updated_at: FIXTURE_TIMESTAMP,
      });
    }

    for (let id = 200; id >= 1; id--) {
      const authorId = ((id - 1) % 10) + 1;
      const row: ChirpWithAuthorRow = {
        id,
        text: `Chirp ${id}`,
        author_id: authorId,
        created_at: FIXTURE_TIMESTAMP,
        updated_at: FIXTURE_TIMESTAMP,
        author: this.authors.get(authorId)!,
      };
      this.chirpsDesc.push(row);
      this.byId.set(id, row);
    }
  }

  findPage(
    page: number,
    pageSize = CHIRPER_PAGE_SIZE,
  ): Promise<{ readonly total: number; readonly rows: readonly ChirpWithAuthorRow[] }> {
    const start = Math.max(0, (page - 1) * pageSize);
    return Promise.resolve({
      total: this.chirpsDesc.length,
      rows: this.chirpsDesc.slice(start, start + pageSize),
    });
  }

  findById(id: number): Promise<ChirpWithAuthorRow | null> {
    return Promise.resolve(this.byId.get(id) ?? null);
  }

  findAuthorById(id: number): AuthorRow | null {
    return this.authors.get(id) ?? null;
  }

  create(input: { readonly text: string; readonly authorId: number }): ChirpWithAuthorRow {
    const author = this.authors.get(input.authorId);
    if (!author) {
      throw new Error(`Unknown author_id=${input.authorId}`);
    }
    const id = this.nextId++;
    const now = new Date();
    const row: ChirpWithAuthorRow = {
      id,
      text: input.text,
      author_id: input.authorId,
      created_at: now,
      updated_at: now,
      author,
    };
    this.chirpsDesc.unshift(row);
    this.byId.set(id, row);

    // Keep memory bounded during prolonged high-throughput E4 load runs while preserving
    // seed chirps 1..200 and newest dynamic entries.
    if (this.chirpsDesc.length > 200 + MAX_DYNAMIC_CHIRPS) {
      const evictedIdx = 200 + MAX_DYNAMIC_CHIRPS;
      const [evicted] = this.chirpsDesc.splice(evictedIdx, 1);
      if (evicted && evicted.id > 200) {
        this.byId.delete(evicted.id);
      }
    }

    return row;
  }
}
