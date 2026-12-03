export type BulkMode = 'createAndCount' | 'createAll' | 'sqlInsert';

export interface ChirpAttributes {
  readonly category: string;
  readonly priority: number;
  readonly tags: readonly string[];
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

export const CATEGORIES: readonly ['tech', 'news', 'science', 'general'] = [
  'tech',
  'news',
  'science',
  'general',
] as const;
export const SEED_AUTHOR_COUNT = 10;
export const SEED_CHIRP_COUNT = 1000;

export function parsePoolSize(raw: string | undefined, fallback = 20): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 256 ? Math.trunc(n) : fallback;
}

export function parseBulkMode(raw: string | undefined): BulkMode {
  const norm = raw?.trim();
  if (norm === 'createAll' || norm === 'sqlInsert') return norm;
  return 'createAndCount';
}

export function resolveConnectionString(): string {
  const raw = Deno.env.get('DATABASE_URL') ?? Deno.env.get('POSTGRES_URI');
  if (raw && raw.trim().length > 0) return raw.trim();
  return 'postgresql://postgres:postgres@127.0.0.1:5432/chirper';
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
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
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
