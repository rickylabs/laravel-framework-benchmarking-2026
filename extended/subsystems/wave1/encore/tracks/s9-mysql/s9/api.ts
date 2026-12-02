import { isMainThread } from "node:worker_threads";
import { api, APIError, type Query } from "encore.dev/api";
import mysql, { type Pool, type PoolOptions, type RowDataPacket } from "mysql2/promise";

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

interface ChirpJoinRow extends RowDataPacket {
  id: number | bigint | string;
  text: string;
  author_id: number | bigint | string;
  attributes: ChirpAttributes | string;
  counter: number;
  created_at: Date | string;
  author_username: string;
}

interface CountRow extends RowDataPacket {
  count: number;
}

interface LockRow extends RowDataPacket {
  id: number | bigint | string;
  counter: number;
}

const CATEGORIES = ["tech", "news", "ops", "bench"] as const;
const PAGE_SIZE = 50;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function getPoolOptions(): PoolOptions {
  const connectionLimit = parsePositiveInt(
    process.env.DB_POOL_SIZE ?? process.env.DB_MAX_CONNECTIONS,
    25,
  );
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    const parsed = new URL(databaseUrl);
    return {
      host: parsed.hostname || "db",
      port: parsed.port ? Number(parsed.port) : 3306,
      user: decodeURIComponent(parsed.username || "root"),
      password: parsed.password ? decodeURIComponent(parsed.password) : "root",
      database: parsed.pathname.replace(/^\//, "") || "chirper",
      timezone: "Z",
      connectionLimit,
      waitForConnections: true,
      allowPublicKeyRetrieval: true,
    };
  }
  return {
    host: process.env.DB_HOST || "db",
    port: parsePositiveInt(process.env.DB_PORT, 3306),
    user: process.env.DB_USERNAME || process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "root",
    database: process.env.DB_DATABASE || process.env.DB_NAME || "chirper",
    timezone: "Z",
    connectionLimit,
    waitForConnections: true,
    allowPublicKeyRetrieval: true,
  };
}

let poolInstance: Pool | null = null;
function getPool(): Pool {
  if (!poolInstance) {
    poolInstance = mysql.createPool(getPoolOptions());
  }
  return poolInstance;
}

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

    const [rows] = await getPool().query<ChirpJoinRow[]>(
      `SELECT
         c.id,
         c.text,
         c.author_id,
         c.attributes,
         c.counter,
         c.created_at,
         a.username AS author_username
       FROM chirps c
       INNER JOIN authors a ON a.id = c.author_id
       WHERE c.id = ?
       LIMIT 1`,
      [id],
    );
    const row = rows[0];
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
    const pool = getPool();

    const [[countRow]] = await pool.query<CountRow[]>(
      "SELECT COUNT(*) AS count FROM chirps",
    );
    const [rows] = await pool.query<ChirpJoinRow[]>(
      `SELECT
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
       LIMIT ? OFFSET ?`,
      [PAGE_SIZE, offset],
    );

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

    const ph: string[] = [];
    const vals: Array<string | number> = [];
    for (let idx = 0; idx < count; idx++) {
      const n1 = idx + 1;
      ph.push("(?, ?, ?, 0)");
      vals.push(
        `Bulk chirp ${n1}`,
        1 + (idx % 10),
        JSON.stringify({
          category: CATEGORIES[idx % CATEGORIES.length],
          priority: 1 + (idx % 5),
          verified: n1 % 2 === 0,
          region: n1 % 3 === 0 ? "eu" : "us",
        }),
      );
    }

    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO chirps (text, author_id, attributes, counter) VALUES ${ph.join(", ")}`,
        vals,
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }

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

    const [rows] = await getPool().query<ChirpJoinRow[]>(
      `SELECT
         c.id,
         c.text,
         c.author_id,
         c.attributes,
         c.counter,
         c.created_at,
         a.username AS author_username
       FROM chirps c
       INNER JOIN authors a ON a.id = c.author_id
       WHERE JSON_UNQUOTE(JSON_EXTRACT(c.attributes, '$.category')) = ?
         AND CAST(JSON_EXTRACT(c.attributes, '$.priority') AS SIGNED) >= ?
       ORDER BY c.id DESC
       LIMIT 25`,
      [category, minPriority],
    );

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

    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<LockRow[]>(
        "SELECT id, counter FROM chirps WHERE id = ? FOR UPDATE",
        [id],
      );
      const row = rows[0];
      if (!row) {
        await conn.rollback();
        throw APIError.notFound("Chirp not found");
      }
      const nextCounter = Number(row.counter) + 1;
      await conn.query("UPDATE chirps SET counter = ? WHERE id = ?", [
        nextCounter,
        id,
      ]);
      await conn.commit();
      return { id: Number(row.id), counter: nextCounter };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  },
);

if (process.env.WAVE1_RUNTIME === "1" && isMainThread) {
  const stop = () => {
    void poolInstance?.end();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
