/**
 * PostgreSQL 18 database module wired with @netscript/database/adapters/postgres
 * and @prisma/adapter-pg.
 *
 * @module
 */

import { enablePrismaTracing } from '@netscript/database/tracing';
import { PrismaPg } from '@prisma/adapter-pg';
import { parsePoolSize } from '../shared/types.ts';
import { PrismaClient as PostgresClient } from './schema/.generated/client.server.ts';

if (Deno.env.get('OTEL_DENO') === 'true') {
  enablePrismaTracing();
}

let client: PostgresClient | null = null;

function getClientSync(): PostgresClient {
  if (!client) {
    const connectionString = resolveConnectionString('POSTGRES_URI');
    if (!connectionString) {
      throw new Error('PostgreSQL connection string not found.');
    }
    Deno.env.set('POSTGRES_URI', connectionString);
    Deno.env.set('DATABASE_URL', connectionString);

    const poolSize = parsePoolSize(Deno.env.get('DB_MAX_CONNECTIONS'), 20);
    // Construct PrismaPg directly with `max: poolSize` so DB_MAX_CONNECTIONS is honored
    // and Prisma 7's `adapterName` SqlDriverAdapterFactory contract is satisfied.
    const driverAdapter = new PrismaPg({ connectionString, max: poolSize });

    client = new PostgresClient({
      adapter: driverAdapter,
    });
  }
  return client;
}

/** Get the PostgreSQL Prisma client. */
export function getPostgres(): Promise<PostgresClient> {
  return Promise.resolve(getClientSync());
}

/** Unified PostgreSQL database facade for this workspace. */
export const db = {
  provider: 'postgres' as const,

  get postgres(): PostgresClient {
    return getClientSync();
  },

  get client(): PostgresClient {
    return getClientSync();
  },

  getClient(): Promise<PostgresClient> {
    return Promise.resolve(getClientSync());
  },

  async disconnect(): Promise<void> {
    if (client) {
      await client.$disconnect();
      client = null;
    }
  },

  async healthCheck(): Promise<Record<string, boolean>> {
    try {
      await getClientSync().$queryRawUnsafe('SELECT 1');
      return { postgres: true };
    } catch {
      return { postgres: false };
    }
  },
};

function resolveConnectionString(
  envKey: string,
  fallback?: string,
): string | undefined {
  const rawValue = Deno.env.get(envKey) ?? Deno.env.get('DATABASE_URL') ?? fallback;
  if (!rawValue) {
    return undefined;
  }

  return normalizeDatabaseUrl(rawValue);
}

// @generated from @netscript/database/connection-strings/postgres.
// Do not edit. Run deno task gen:assets-barrel to refresh the shared implementation.

class AdoNetConnectionStringSyntaxError extends Error {
  constructor() {
    super('Invalid ADO.NET connection string syntax.');
    this.name = 'AdoNetConnectionStringSyntaxError';
  }
}

function* tokenizeAdoNetConnectionString(
  input: string,
): Generator<{ key: string; value: string }> {
  let index = 0;
  while (index < input.length) {
    while (index < input.length && (input[index] === ';' || /\s/.test(input[index]))) index++;
    if (index === input.length) return;

    const keyStart = index;
    while (index < input.length && input[index] !== '=' && input[index] !== ';') index++;
    const key = input.slice(keyStart, index).trim().toLowerCase();
    if (!key || input[index] !== '=') throw new AdoNetConnectionStringSyntaxError();
    index++;
    while (index < input.length && /\s/.test(input[index])) index++;

    let value: string;
    const quote = input[index];
    if (quote === '"' || quote === "'") {
      index++;
      value = '';
      let closed = false;
      while (index < input.length) {
        const char = input[index++];
        if (char !== quote) {
          value += char;
        } else if (input[index] === quote) {
          value += quote;
          index++;
        } else {
          closed = true;
          break;
        }
      }
      if (!closed) throw new AdoNetConnectionStringSyntaxError();
      while (index < input.length && /\s/.test(input[index])) index++;
      if (index < input.length && input[index] !== ';') {
        throw new AdoNetConnectionStringSyntaxError();
      }
    } else {
      const valueStart = index;
      while (index < input.length && input[index] !== ';') index++;
      value = input.slice(valueStart, index).trim();
    }

    yield { key, value };
  }
}

type PostgresConnectionStringErrorReason =
  | 'duplicate-key'
  | 'unsupported-key'
  | 'unsupported-value'
  | 'invalid-format';

class PostgresConnectionStringError extends Error {
  readonly reason: PostgresConnectionStringErrorReason;
  readonly key?: string;

  constructor(reason: PostgresConnectionStringErrorReason, key?: string) {
    super(`Cannot normalize PostgreSQL connection string: ${reason}.`);
    this.name = 'PostgresConnectionStringError';
    this.reason = reason;
    this.key = key;
  }
}

const OPTION_KEYS: ReadonlyMap<string, string> = new Map([
  ['host', 'host'],
  ['server', 'host'],
  ['port', 'port'],
  ['database', 'database'],
  ['username', 'username'],
  ['user id', 'username'],
  ['user name', 'username'],
  ['userid', 'username'],
  ['uid', 'username'],
  ['password', 'password'],
  ['pwd', 'password'],
  ['psw', 'password'],
  ['db', 'database'],
  ['ssl mode', 'sslmode'],
  ['sslmode', 'sslmode'],
]);

const SSL_MODES: ReadonlyMap<string, string> = new Map([
  ['disable', 'disable'],
  ['prefer', 'prefer'],
  ['require', 'require'],
  ['verifyca', 'verify-ca'],
  ['verify-ca', 'verify-ca'],
  ['verifyfull', 'verify-full'],
  ['verify-full', 'verify-full'],
]);

function normalizePostgresConnectionString(connectionString: string): string {
  if (/^postgres(?:ql)?:\/\//i.test(connectionString)) return connectionString;

  const parts = readPostgresOptions(connectionString);
  const host = parts.get('host') ?? 'localhost';
  const port = parts.get('port') ?? '5432';
  const database = parts.get('database') ?? 'postgres';
  const username = parts.get('username') ?? 'postgres';
  const password = parts.get('password') ?? '';
  const sslmode = parts.get('sslmode');
  const tls = sslmode === undefined ? '' : `?${new URLSearchParams({ sslmode })}`;
  return `postgres://${username}:${password}@${host}:${port}/${database}${tls}`;
}

function readPostgresOptions(input: string): Map<string, string> {
  const parts = new Map<string, string>();
  try {
    for (const { key, value } of tokenizeAdoNetConnectionString(input)) {
      const option = OPTION_KEYS.get(key);
      if (!option) throw new PostgresConnectionStringError('unsupported-key', key);
      if (parts.has(option)) throw new PostgresConnectionStringError('duplicate-key', option);
      parts.set(option, translatePostgresValue(option, key, value));
    }
  } catch (error) {
    if (error instanceof AdoNetConnectionStringSyntaxError) {
      throw new PostgresConnectionStringError('invalid-format');
    }
    throw error;
  }
  if (parts.size === 0) throw new PostgresConnectionStringError('invalid-format');
  return parts;
}

function translatePostgresValue(option: string, key: string, value: string): string {
  if (option === 'sslmode') {
    const mode = SSL_MODES.get(value.toLowerCase());
    if (mode) return mode;
  } else if (option === 'host') {
    if (isSingleHost(value)) return value;
    if (isSingleHost(`[${value}]`)) return `[${value}]`;
  } else if (option === 'port') {
    if (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535) {
      return String(Number(value));
    }
  } else if (option === 'database') {
    if (value && value !== '.' && value !== '..') return encodePostgresValue(value, key);
  } else if (option === 'password' || value) {
    return encodePostgresValue(value, key);
  }
  throw new PostgresConnectionStringError('unsupported-value', key);
}

function encodePostgresValue(value: string, key: string): string {
  if (value.includes('\0')) throw new PostgresConnectionStringError('unsupported-value', key);
  try {
    return encodeURIComponent(value).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  } catch (error) {
    if (error instanceof URIError) {
      throw new PostgresConnectionStringError('unsupported-value', key);
    }
    throw error;
  }
}

function isSingleHost(value: string): boolean {
  if (/^[a-z\d_.-]+$/i.test(value)) return true;
  if (!/^\[[a-f\d:]+\]$/i.test(value)) return false;
  try {
    new URL(`http://${value}`);
    return true;
  } catch {
    return false;
  }
}

function normalizeDatabaseUrl(value: string): string {
  return normalizePostgresConnectionString(value.trim());
}

export * from './schema/.generated/client.server.ts';

/** Database client map for typed service contexts. */
export type DB = {
  readonly postgres: PostgresClient;
  readonly client: PostgresClient;
};

export { PostgresClient };
export default db;
