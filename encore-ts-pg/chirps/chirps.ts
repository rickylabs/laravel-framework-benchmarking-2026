import { api, APIError, type Query } from "encore.dev/api";
import { SQLDatabase } from "encore.dev/storage/sqldb";

const PAGE_SIZE = 50;
const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE);

export const db = new SQLDatabase("chirper", {
  migrations: "./migrations",
});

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

export interface ListChirpsRequest {
  page?: Query<number>;
}

export interface ListChirpsResponse {
  count: number;
  next: string | null;
  previous: string | null;
  results: ChirpDto[];
}

export interface GetChirpRequest {
  id: number;
}

export interface HealthResponse {
  status: string;
}

interface CountRow {
  count: number;
}

interface ChirpJoinRow {
  id: number | bigint;
  text: string;
  author_id: number | bigint;
  created_at: Date | string;
  updated_at: Date | string;
  author_username: string;
  author_created_at: Date | string;
  author_updated_at: Date | string;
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

function mapChirpRow(row: ChirpJoinRow): ChirpDto {
  const authorId = Number(row.author_id);
  return {
    id: Number(row.id),
    text: row.text,
    author_id: authorId,
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at),
    author: {
      id: authorId,
      username: row.author_username,
      created_at: toIsoTimestamp(row.author_created_at),
      updated_at: toIsoTimestamp(row.author_updated_at),
    },
  };
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<HealthResponse> => {
    return { status: "ok" };
  },
);

export const list = api(
  { expose: true, method: "GET", path: "/api/v1/chirps" },
  async (params: ListChirpsRequest): Promise<ListChirpsResponse> => {
    const page = params.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE) {
      throw APIError.invalidArgument("Page must be a positive integer within range.");
    }

    const countRow = await db.queryRow<CountRow>`
      SELECT COUNT(*)::int AS count FROM chirps
    `;
    const count = Number(countRow?.count ?? 0);
    const lastPage = count > 0 ? Math.ceil(count / PAGE_SIZE) : 1;

    if (page > lastPage) {
      throw APIError.notFound("Invalid page.");
    }

    const offset = (page - 1) * PAGE_SIZE;
    const results: ChirpDto[] = [];
    for await (const row of db.query<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.created_at,
        c.updated_at,
        a.username AS author_username,
        a.created_at AS author_created_at,
        a.updated_at AS author_updated_at
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      ORDER BY c.id DESC
      LIMIT ${PAGE_SIZE} OFFSET ${offset}
    `) {
      results.push(mapChirpRow(row));
    }

    return {
      count,
      next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
      previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
      results,
    };
  },
);

export const show = api(
  { expose: true, method: "GET", path: "/api/v1/chirps/:id" },
  async ({ id }: GetChirpRequest): Promise<ChirpDto> => {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw APIError.notFound("Chirp not found.");
    }

    const row = await db.queryRow<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.created_at,
        c.updated_at,
        a.username AS author_username,
        a.created_at AS author_created_at,
        a.updated_at AS author_updated_at
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      WHERE c.id = ${id}
      LIMIT 1
    `;
    if (!row) {
      throw APIError.notFound("Chirp not found.");
    }

    return mapChirpRow(row);
  },
);
