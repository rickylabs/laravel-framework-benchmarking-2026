import { api, APIError, type Query } from "encore.dev/api";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { createMySqlPool, toIsoTimestamp } from "../shared/mysql";

const PAGE_SIZE = 50;
const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE);

let pool: Pool | undefined;

function getPool(): Pool {
  if (!pool) {
    pool = createMySqlPool();
  }
  return pool;
}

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

interface CountRow extends RowDataPacket {
  count: number | bigint;
}

interface ChirpJoinRow extends RowDataPacket {
  id: number;
  text: string;
  author_id: number;
  created_at: Date | string;
  updated_at: Date | string;
  author_username: string;
  author_created_at: Date | string;
  author_updated_at: Date | string;
}

const COUNT_CHIRPS_SQL = "SELECT COUNT(*) AS count FROM chirps";

const LIST_CHIRPS_SQL = `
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
  LIMIT ? OFFSET ?
`;

const GET_CHIRP_SQL = `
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
  WHERE c.id = ?
  LIMIT 1
`;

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

    const db = getPool();
    const [countRows] = await db.query<CountRow[]>(COUNT_CHIRPS_SQL);
    const count = Number(countRows[0]?.count ?? 0);
    const lastPage = count > 0 ? Math.ceil(count / PAGE_SIZE) : 1;

    if (page > lastPage) {
      throw APIError.notFound("Invalid page.");
    }

    const offset = (page - 1) * PAGE_SIZE;
    const [rows] = await db.query<ChirpJoinRow[]>(LIST_CHIRPS_SQL, [PAGE_SIZE, offset]);

    return {
      count,
      next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
      previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
      results: rows.map(mapChirpRow),
    };
  },
);

export const show = api(
  { expose: true, method: "GET", path: "/api/v1/chirps/:id" },
  async ({ id }: GetChirpRequest): Promise<ChirpDto> => {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw APIError.notFound("Chirp not found.");
    }

    const db = getPool();
    const [rows] = await db.query<ChirpJoinRow[]>(GET_CHIRP_SQL, [id]);
    const row = rows[0];
    if (!row) {
      throw APIError.notFound("Chirp not found.");
    }

    return mapChirpRow(row);
  },
);
