/**
 * Pure domain helpers and DTO serializers for Chirper.
 *
 * @module
 */

import type { AuthorDto, ChirpDto, ChirpPageDto } from '@netscript-deno/contracts';
import type { AuthorRow, ChirpWithAuthorRow } from '@netscript-deno/database';

/** Fixed benchmark feed page size matching upstream Chirper implementations. */
export const CHIRPER_PAGE_SIZE = 50;

/** Serialize a Prisma Author row to the wire DTO shape. */
export function serializeAuthor(author: AuthorRow): AuthorDto {
  return {
    id: author.id,
    username: author.username,
    created_at: author.created_at.toISOString(),
    updated_at: author.updated_at.toISOString(),
  };
}

/** Serialize a Prisma Chirp + nested Author row to the wire DTO shape. */
export function serializeChirp(chirp: ChirpWithAuthorRow): ChirpDto {
  return {
    id: chirp.id,
    text: chirp.text,
    author_id: chirp.author_id,
    created_at: chirp.created_at.toISOString(),
    updated_at: chirp.updated_at.toISOString(),
    author: serializeAuthor(chirp.author),
  };
}

/** Build a paginated feed envelope, returning null when the page exceeds lastPage. */
export function buildChirpPage(
  total: number,
  page: number,
  rows: readonly ChirpWithAuthorRow[],
  pageSize = CHIRPER_PAGE_SIZE,
): ChirpPageDto | null {
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  if (page < 1 || page > lastPage) {
    return null;
  }

  return {
    count: total,
    next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
    previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
    results: rows.map(serializeChirp),
  };
}
