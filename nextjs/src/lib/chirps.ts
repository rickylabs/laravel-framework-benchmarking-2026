import type { Author, Chirp } from "@/generated/prisma/client";

export const PAGE_SIZE = 50;
export const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE);

export interface AuthorDto {
  id: number;
  username: string;
  created_at: string;
  updated_at: string;
}

export interface ChirpDto {
  id: number;
  text: string;
  author_id: number;
  created_at: string;
  updated_at: string;
  author: AuthorDto;
}

function toIsoTimestamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
    return value;
  }
  return new Date(0).toISOString();
}

export function toChirpDto(chirp: Chirp & { author: Author }): ChirpDto {
  return {
    id: chirp.id,
    text: chirp.text,
    author_id: chirp.author_id,
    created_at: toIsoTimestamp(chirp.created_at),
    updated_at: toIsoTimestamp(chirp.updated_at),
    author: {
      id: chirp.author.id,
      username: chirp.author.username,
      created_at: toIsoTimestamp(chirp.author.created_at),
      updated_at: toIsoTimestamp(chirp.author.updated_at),
    },
  };
}
