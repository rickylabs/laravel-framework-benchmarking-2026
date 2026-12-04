/**
 * Shared S9 ORM domain contracts, deterministic seed data, and DB utilities.
 */

export type DbEngine = 'postgres' | 'mysql';
export type OrmMode = 'prisma' | 'raw' | 'pg-fast';

export interface ChirpAttributes {
  readonly category: string;
  readonly priority: number;
  readonly tags: readonly string[];
  readonly [key: string]: unknown;
}

export interface AuthorDto {
  readonly id: number;
  readonly username: string;
}

export interface ChirpDto {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly attributes: ChirpAttributes;
  readonly counter: number;
  readonly created_at: string;
  readonly author: AuthorDto;
}

export interface PageResult {
  readonly items: readonly ChirpDto[];
  readonly count: number;
  readonly page: number;
}

export interface JsonbResult {
  readonly items: readonly ChirpDto[];
  readonly count: number;
}

export interface LockResult {
  readonly id: number;
  readonly counter: number;
}

export interface S9Repository {
  getPk(id: number): Promise<ChirpDto | null>;
  getPage(page: number, perPage?: number): Promise<PageResult>;
  bulkInsert(count: number): Promise<number>;
  findJsonb(category: string, minPriority: number, limit?: number): Promise<JsonbResult>;
  lockIncrement(id: number): Promise<LockResult | null>;
  close(): Promise<void>;
}

export interface PrismaChirpRecord {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly attributes: unknown;
  readonly counter: number;
  readonly created_at: Date | string;
  readonly author: {
    readonly id: number;
    readonly username: string;
  };
}

export interface S9PrismaChirpDelegate {
  findUnique(args: {
    readonly where: { readonly id: number };
    readonly relationLoadStrategy?: 'join' | 'query';
    readonly include: { readonly author: true };
  }): PromiseLike<PrismaChirpRecord | null>;
  count(): PromiseLike<number>;
  findMany(args: {
    readonly where?: Record<string, unknown>;
    readonly relationLoadStrategy?: 'join' | 'query';
    readonly include: { readonly author: true };
    readonly orderBy: { readonly id: 'asc' | 'desc' };
    readonly skip?: number;
    readonly take?: number;
  }): PromiseLike<PrismaChirpRecord[]>;
  createMany(args: {
    readonly data: Array<{
      readonly text: string;
      readonly author_id: number;
      readonly attributes: Record<string, unknown>;
      readonly counter: number;
    }>;
  }): PromiseLike<{ readonly count: number }>;
  update(args: {
    readonly where: { readonly id: number };
    readonly data: { readonly counter: { readonly increment: number } };
    readonly select: { readonly id: true; readonly counter: true };
  }): PromiseLike<{ readonly id: number; readonly counter: number }>;
}

export interface S9PrismaTx {
  readonly chirp: S9PrismaChirpDelegate;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): PromiseLike<T>;
}

export interface S9PrismaClient extends S9PrismaTx {
  $transaction<T>(
    fn: (tx: S9PrismaTx) => Promise<T>,
    options?: { readonly maxWait?: number; readonly timeout?: number },
  ): Promise<T>;
  $disconnect(): Promise<void>;
}

export const CATEGORIES = ['tech', 'news', 'science', 'general'] as const;
export const SEED_AUTHOR_COUNT = 10;
export const SEED_CHIRP_COUNT = 1000;

export function parseDbEngine(raw: string | undefined): DbEngine {
  return raw?.trim().toLowerCase() === 'mysql' ? 'mysql' : 'postgres';
}

export function parseOrmMode(raw: string | undefined): OrmMode {
  const norm = raw?.trim().toLowerCase();
  if (norm === 'pg-fast') return 'pg-fast';
  return norm === 'raw' ? 'raw' : 'prisma';
}

export function parsePoolSize(raw: string | undefined, fallback = 20): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 256 ? Math.trunc(n) : fallback;
}

export function resolveConnectionString(engine: DbEngine): string {
  const specific = engine === 'mysql' ? Deno.env.get('MYSQL_URI') : Deno.env.get('POSTGRES_URI');
  const raw = Deno.env.get('DATABASE_URL') ?? specific;
  if (raw && raw.trim().length > 0) return raw.trim();
  return engine === 'mysql'
    ? 'mysql://root:root@127.0.0.1:3306/chirper'
    : 'postgres://postgres:postgres@127.0.0.1:5432/chirper';
}

export function deterministicAttributes(seq: number, source = 'seed'): ChirpAttributes {
  const idx = Math.max(0, seq - 1);
  return {
    category: CATEGORIES[idx % CATEGORIES.length],
    priority: (idx % 5) + 1,
    tags: ['wave1', idx % 2 === 0 ? 'odd' : 'even', source],
  };
}

export function normalizeAttributes(raw: unknown): ChirpAttributes {
  let obj: Record<string, unknown> = {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw as Record<string, unknown>;
  }
  const category = typeof obj.category === 'string' ? obj.category : 'general';
  const priority = Number(obj.priority ?? 1);
  const tags = Array.isArray(obj.tags) ? obj.tags.map((t) => String(t)) : [];
  return { ...obj, category, priority: Number.isFinite(priority) ? priority : 1, tags };
}

export function normalizeIsoTimestamp(raw: Date | string): string {
  if (raw instanceof Date) return raw.toISOString();
  const s = String(raw);
  if (s.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(s)) return s;
  const parsed = new Date(s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString();
}
