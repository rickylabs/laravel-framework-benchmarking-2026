import { api, APIError, type Query } from "encore.dev/api";
import { SQLDatabase } from "encore.dev/storage/sqldb";

export const db = new SQLDatabase("chirper", {
  migrations: "./migrations",
});

interface ChirpAttributes {
  category: string;
  priority: number;
  verified: boolean;
  region: string;
}

interface S9ChirpDto {
  id: number;
  text: string;
  author_id: number;
  attributes: ChirpAttributes;
  counter: number;
  created_at: string;
  author: {
    id: number;
    username: string;
  };
}

interface ChirpJoinRow {
  id: number | bigint;
  text: string;
  author_id: number | bigint;
  attributes: ChirpAttributes | string;
  counter: number;
  created_at: Date | string;
  author_username: string;
}

const CATEGORIES = ["tech", "news", "ops", "bench"] as const;
const PAGE_SIZE = 50;

function toIsoTimestamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
    return value;
  }
  return new Date(0).toISOString();
}

function parseAttributes(raw: ChirpAttributes | string): ChirpAttributes {
  if (typeof raw === "string") {
    return JSON.parse(raw) as ChirpAttributes;
  }
  return raw;
}

function mapChirpRow(row: ChirpJoinRow): S9ChirpDto {
  const authorId = Number(row.author_id);
  return {
    id: Number(row.id),
    text: row.text,
    author_id: authorId,
    attributes: parseAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: toIsoTimestamp(row.created_at),
    author: {
      id: authorId,
      username: row.author_username,
    },
  };
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const pk = api(
  { expose: true, method: "GET", path: "/orm/pk/:id" },
  async ({ id }: { id: number }): Promise<S9ChirpDto> => {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw APIError.notFound("Chirp not found");
    }

    const row = await db.queryRow<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.attributes,
        c.counter,
        c.created_at,
        a.username AS author_username
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      WHERE c.id = ${id}
      LIMIT 1
    `;
    if (!row) {
      throw APIError.notFound("Chirp not found");
    }
    return mapChirpRow(row);
  },
);

export const page = api(
  { expose: true, method: "GET", path: "/orm/page" },
  async (params: {
    page?: Query<number>;
  }): Promise<{ items: S9ChirpDto[]; count: number; page: number }> => {
    const p = params.page ?? 1;
    if (!Number.isSafeInteger(p) || p < 1) {
      throw APIError.invalidArgument("Invalid page");
    }
    const offset = (p - 1) * PAGE_SIZE;

    const countRow = await db.queryRow<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM chirps
    `;
    const rows = await db.queryAll<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.attributes,
        c.counter,
        c.created_at,
        a.username AS author_username
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      ORDER BY c.id DESC
      LIMIT ${PAGE_SIZE} OFFSET ${offset}
    `;

    return {
      items: rows.map(mapChirpRow),
      count: Number(countRow?.count ?? 0),
      page: p,
    };
  },
);

export const bulk = api(
  { expose: true, method: "POST", path: "/orm/bulk", tags: ["status:201"] },
  async (params: { count?: number }): Promise<{ inserted: number }> => {
    const raw = Number(params.count ?? 100);
    const count = Number.isSafeInteger(raw) && raw >= 1 && raw <= 10_000 ? raw : 100;

    const rows = Array.from({ length: count }, (_, idx) => {
      const n1 = idx + 1;
      return {
        text: `Bulk chirp ${n1}`,
        author_id: 1 + (idx % 10),
        attributes: {
          category: CATEGORIES[idx % CATEGORIES.length],
          priority: 1 + (idx % 5),
          verified: n1 % 2 === 0,
          region: n1 % 3 === 0 ? "eu" : "us",
        },
        counter: 0,
      };
    });

    await using tx = await db.begin();
    await tx.exec`
      INSERT INTO chirps (text, author_id, attributes, counter)
      SELECT x.text, x.author_id, x.attributes, x.counter
      FROM jsonb_to_recordset((${JSON.stringify(rows)}::text)::jsonb)
        AS x(text text, author_id bigint, attributes jsonb, counter int)
    `;
    await tx.commit();

    return { inserted: count };
  },
);

export const jsonb = api(
  { expose: true, method: "GET", path: "/orm/jsonb" },
  async (params: {
    category?: Query<string>;
    minPriority?: Query<number>;
  }): Promise<{ items: S9ChirpDto[]; count: number }> => {
    const category =
      params.category && params.category.trim().length > 0
        ? params.category.trim()
        : "tech";
    const minPriority =
      params.minPriority !== undefined && Number.isSafeInteger(params.minPriority)
        ? params.minPriority
        : 1;

    const rows = await db.queryAll<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.attributes,
        c.counter,
        c.created_at,
        a.username AS author_username
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      WHERE c.attributes @> jsonb_build_object('category', ${category}::text)
        AND (c.attributes ->> 'priority')::int >= ${minPriority}
      ORDER BY c.id DESC
      LIMIT 25
    `;

    const items = rows.map(mapChirpRow);
    return { items, count: items.length };
  },
);

export const lock = api(
  { expose: true, method: "POST", path: "/orm/lock/:id" },
  async ({ id }: { id: number }): Promise<{ id: number; counter: number }> => {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw APIError.notFound("Chirp not found");
    }

    await using tx = await db.begin();
    const row = await tx.queryRow<{ id: number | bigint; counter: number }>`
      SELECT id, counter
      FROM chirps
      WHERE id = ${id}
      FOR UPDATE
    `;
    if (!row) {
      throw APIError.notFound("Chirp not found");
    }
    const nextCounter = Number(row.counter) + 1;
    await tx.exec`
      UPDATE chirps
      SET counter = ${nextCounter}
      WHERE id = ${id}
    `;
    await tx.commit();

    return { id: Number(row.id), counter: nextCounter };
  },
);
