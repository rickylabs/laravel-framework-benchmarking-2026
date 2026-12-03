/**
 * Shared S9 & Phase C Chirper contracts, env parsing, and deterministic fixture builders.
 */

export type DbEngine = 'postgres' | 'mysql';
export type MikroOrmMode = 'uow' | 'lean';
export type SpikeMode = 's9' | 'chirper';

export interface ChirpAttributes {
  readonly category: string;
  readonly priority: number;
  readonly tags: readonly string[];
  readonly verified?: boolean;
  readonly region?: string;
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

export interface ChirperAuthorDto {
  readonly id: number;
  readonly username: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ChirperChirpDto {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly author: ChirperAuthorDto;
}

export interface ChirperPageDto {
  readonly count: number;
  readonly next: string | null;
  readonly previous: string | null;
  readonly results: readonly ChirperChirpDto[];
}

export interface ChirperRepository {
  findPage(page: number, pageSize: number): Promise<ChirperPageDto | null>;
  findById(id: number): Promise<ChirperChirpDto | null>;
  close(): Promise<void>;
}

export const CATEGORIES = ['tech', 'news', 'ops', 'bench'] as const;
export const SEED_AUTHOR_COUNT = 10;
export const S9_SEED_CHIRP_COUNT = 1000;
export const CHIRPER_SEED_CHIRP_COUNT = 200;
export const CHIRPER_SEED_TIMESTAMP: Date = new Date('2026-01-01T00:00:00.000Z');

export function parseDbEngine(raw: string | undefined): DbEngine {
  return raw?.trim().toLowerCase() === 'mysql' ? 'mysql' : 'postgres';
}

export function parseOrmMode(raw: string | undefined): MikroOrmMode {
  return raw?.trim().toLowerCase() === 'lean' ? 'lean' : 'uow';
}

export function parseSpikeMode(raw: string | undefined): SpikeMode {
  return raw?.trim().toLowerCase() === 'chirper' ? 'chirper' : 's9';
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
    verified: seq % 2 === 0,
    region: seq % 3 === 0 ? 'eu' : 'us',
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
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}T.*Z$/.test(s)) return s;
  let iso = s.includes('T') ? s : s.replace(' ', 'T');
  iso = iso.replace(/([+-]\d{2})$/, '$1:00').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const hasOffset = /(?:Z|[+-]\d{2}:\d{2})$/.test(iso);
  const parsed = new Date(hasOffset ? iso : `${iso}Z`);
  return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString();
}
