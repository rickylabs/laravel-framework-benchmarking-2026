/**
 * Environment configuration, static RBAC credentials, and deterministic SHA-256 helpers.
 *
 * @module
 */

import type { StaticCredentialPrincipal } from '@netscript/service/auth';

export interface EnterpriseEnvConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly chirpsServiceUrl: string;
  readonly otelEndpoint: string | null;
  readonly serviceName: string;
  readonly quotaMaxRequests: number;
  readonly quotaWindowMs: number;
  readonly dbMaxConnections: number;
  readonly logLevel: string;
  readonly readerToken: string;
  readonly writerToken: string;
  readonly writer2Token: string;
  readonly adminToken: string;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeLogLevel(raw: string | undefined): string {
  const level = (raw ?? 'warning').trim().toLowerCase();
  return level === 'warn' ? 'warning' : level;
}

export function loadConfig(defaultServiceName = 'chirps-service'): EnterpriseEnvConfig {
  const logLevel = normalizeLogLevel(Deno.env.get('LOG_LEVEL'));
  Deno.env.set('NETSCRIPT_LOG_LEVEL', logLevel);

  const otelRaw = (Deno.env.get('OTEL_EXPORTER_OTLP_ENDPOINT') ?? '').trim();
  return {
    port: parsePositiveInt(Deno.env.get('PORT'), 8000),
    databaseUrl: (Deno.env.get('DATABASE_URL') ?? 'postgres://postgres:postgres@db:5432/chirper').trim(),
    redisUrl: (Deno.env.get('REDIS_URL') ?? 'redis://redis:6379').trim(),
    chirpsServiceUrl: (Deno.env.get('CHIRPS_SERVICE_URL') ?? 'http://proxy:8001').trim().replace(/\/+$/, ''),
    otelEndpoint: otelRaw.length > 0 ? otelRaw.replace(/\/+$/, '') : null,
    serviceName: (Deno.env.get('SERVICE_NAME') ?? defaultServiceName).trim(),
    quotaMaxRequests: parsePositiveInt(Deno.env.get('QUOTA_MAX_REQUESTS'), 10_000),
    quotaWindowMs: parsePositiveInt(Deno.env.get('QUOTA_WINDOW_SECONDS'), 60) * 1000,
    dbMaxConnections: parsePositiveInt(Deno.env.get('DB_MAX_CONNECTIONS'), 20),
    logLevel,
    readerToken: (Deno.env.get('READER_TOKEN') ?? 'tok-reader').trim(),
    writerToken: (Deno.env.get('WRITER_TOKEN') ?? 'tok-writer').trim(),
    writer2Token: (Deno.env.get('WRITER2_TOKEN') ?? 'tok-writer-2').trim(),
    adminToken: (Deno.env.get('ADMIN_TOKEN') ?? 'tok-admin').trim(),
  };
}

export function buildCredentialsMap(
  cfg: EnterpriseEnvConfig,
): Readonly<Record<string, StaticCredentialPrincipal>> {
  return {
    [cfg.readerToken]: {
      subject: 'usr-reader',
      roles: ['reader'],
      scopes: ['chirps:read', 'stream:read'],
    },
    [cfg.writerToken]: {
      subject: 'usr-writer-1',
      roles: ['writer'],
      scopes: ['chirps:read', 'chirps:write', 'stream:read'],
    },
    [cfg.writer2Token]: {
      subject: 'usr-writer-2',
      roles: ['writer'],
      scopes: ['chirps:read', 'chirps:write', 'stream:read'],
    },
    [cfg.adminToken]: {
      subject: 'usr-admin',
      roles: ['admin', 'writer', 'reader'],
      scopes: ['chirps:read', 'chirps:write', 'stream:read', 'admin:all'],
    },
  };
}

const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function canonicalCreatePayloadHash(input: {
  readonly text: string;
  readonly authorId: number;
  readonly poisonJob?: boolean;
  readonly tags?: string | null;
}): Promise<string> {
  return sha256Hex(JSON.stringify({
    text: input.text,
    authorId: input.authorId,
    poisonJob: input.poisonJob === true,
    tags: input.tags ?? null,
  }));
}
