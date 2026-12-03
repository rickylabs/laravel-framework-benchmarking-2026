import Type, { type Static } from 'typebox';
import { Compile } from 'typebox/compile';

export const AuthorSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
  username: Type.String({ minLength: 1 }),
});

export const ChirpDtoSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
  text: Type.String({ minLength: 1, maxLength: 280 }),
  author_id: Type.Integer({ minimum: 1 }),
  created_at: Type.String(),
  updated_at: Type.String(),
  author: AuthorSchema,
});

export const ChirpsPageDtoSchema = Type.Object({
  items: Type.Array(ChirpDtoSchema),
  count: Type.Integer({ minimum: 0 }),
  page: Type.Integer({ minimum: 1 }),
  next: Type.Union([Type.String(), Type.Null()]),
  previous: Type.Union([Type.String(), Type.Null()]),
});

export const FeedPageDtoSchema = Type.Object({
  items: Type.Array(ChirpDtoSchema),
  count: Type.Integer({ minimum: 0 }),
  page: Type.Integer({ minimum: 1 }),
  next: Type.Union([Type.String(), Type.Null()]),
  previous: Type.Union([Type.String(), Type.Null()]),
  served_by: Type.Literal('feed-bff'),
});

export const CreateChirpInputSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 280 }),
  authorId: Type.Optional(Type.Integer({ minimum: 1 })),
  poisonJob: Type.Optional(Type.Boolean()),
});

export type AuthorDto = Static<typeof AuthorSchema>;
export type ChirpDto = Static<typeof ChirpDtoSchema>;
export type ChirpsPageDto = Static<typeof ChirpsPageDtoSchema>;
export type FeedPageDto = Static<typeof FeedPageDtoSchema>;
export type CreateChirpInput = Static<typeof CreateChirpInputSchema>;

const checkCreateChirp = Compile(CreateChirpInputSchema);

export function parseCreateChirpInput(
  raw: unknown,
): { ok: true; data: CreateChirpInput; trimmedText: string; authorId: number } | { ok: false; message: string } {
  if (!checkCreateChirp.Check(raw)) {
    return { ok: false, message: 'Invalid chirp payload' };
  }
  const trimmedText = raw.text.trim();
  if (trimmedText.length < 1 || trimmedText.length > 280) {
    return { ok: false, message: 'Chirp text must be 1..280 non-whitespace characters' };
  }
  return {
    ok: true,
    data: raw,
    trimmedText,
    authorId: raw.authorId ?? 1,
  };
}

export interface EnterpriseConfig {
  readonly port: number;
  readonly serviceRole: 'bff' | 'chirps';
  readonly serviceName: string;
  readonly clusterWorkers: number;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly chirpsServiceUrl: string;
  readonly dbMaxConnections: number;
  readonly quotaMaxRequests: number;
  readonly quotaWindowMs: number;
  readonly nativeLibPath: string;
  readonly jwtSecret: string;
  readonly readerToken: string;
  readonly writerToken: string;
  readonly writer2Token: string;
  readonly adminToken: string;
}

function intEnv(key: string, fallback: number): number {
  const raw = Deno.env.get(key)?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function loadEnterpriseConfig(): EnterpriseConfig {
  const roleRaw = (Deno.env.get('SERVICE_ROLE') ?? 'chirps').trim().toLowerCase();
  const serviceRole = roleRaw === 'bff' ? 'bff' : 'chirps';
  return {
    port: intEnv('PORT', 8000),
    serviceRole,
    serviceName: (Deno.env.get('SERVICE_NAME') ?? (serviceRole === 'bff' ? 'feed-bff' : 'chirps-service')).trim(),
    clusterWorkers: intEnv('CLUSTER_WORKERS', 1),
    databaseUrl: (Deno.env.get('DATABASE_URL') ?? 'postgres://bench:bench@pg:5432/bench').trim(),
    redisUrl: (Deno.env.get('REDIS_URL') ?? 'redis://redis:6379').trim(),
    chirpsServiceUrl: (Deno.env.get('CHIRPS_SERVICE_URL') ?? 'http://chirps:8000').trim().replace(/\/+$/, ''),
    dbMaxConnections: intEnv('DB_MAX_CONNECTIONS', 16),
    quotaMaxRequests: intEnv('QUOTA_MAX_REQUESTS', 100_000),
    quotaWindowMs: intEnv('QUOTA_WINDOW_SECONDS', 60) * 1000,
    nativeLibPath: (Deno.env.get('SO_PATH') ?? '/app/libspike_native.so').trim(),
    jwtSecret: (Deno.env.get('JWT_SECRET') ?? 'wave2-s8-jwt-secret-key-bench-2026').trim(),
    readerToken: (Deno.env.get('READER_TOKEN') ?? 'tok-reader').trim(),
    writerToken: (Deno.env.get('WRITER_TOKEN') ?? 'tok-writer').trim(),
    writer2Token: (Deno.env.get('WRITER2_TOKEN') ?? 'tok-writer-2').trim(),
    adminToken: (Deno.env.get('ADMIN_TOKEN') ?? 'tok-admin').trim(),
  };
}
