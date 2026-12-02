/**
 * PostgreSQL database module.
 *
 * @module
 */

import { enablePrismaTracing } from '@netscript/database/tracing';
import { PrismaPg } from '@prisma/adapter-pg';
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
    const rawMax = Number(
      Deno.env.get('DB_MAX_CONNECTIONS') ?? Deno.env.get('DB_POOL_SIZE') ?? 20,
    );
    const max = Number.isFinite(rawMax) && rawMax >= 1 && rawMax <= 256 ? Math.trunc(rawMax) : 20;
    Deno.env.set('POSTGRES_URI', connectionString);
    Deno.env.set('DATABASE_URL', connectionString);
    client = new PostgresClient({
      adapter: new PrismaPg({ connectionString, max }),
    });
  }
  return client;
}

/** Get the PostgreSQL Prisma client. */
export function getPostgres(): Promise<PostgresClient> {
  return Promise.resolve(getClientSync());
}

/** Unified database facade for this workspace. */
export const db = {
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

// Source: packages/database/adapters/connection-strings/tokenize-ado-net.ts
/**
 * Report malformed ADO.NET key=value syntax without exposing credentials.
 *
 * @example
 * ```ts
 * import { AdoNetConnectionStringSyntaxError } from '@netscript/database/adapters/mssql';
 * const error = new AdoNetConnectionStringSyntaxError();
 * console.log(error.name);
 * ```
 */
class AdoNetConnectionStringSyntaxError extends Error {
  /** Construct a syntax failure without including the connection string. */
  constructor() {
    super('Invalid ADO.NET connection string syntax.');
    this.name = 'AdoNetConnectionStringSyntaxError';
  }
}

/** Tokenize semicolon-separated key=value pairs, preserving quoted delimiters. */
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

// Source: packages/database/adapters/postgres-connection-string-error.ts
/** Why a PostgreSQL connection string cannot be translated faithfully. */
type PostgresConnectionStringErrorReason =
  | 'duplicate-key'
  | 'unsupported-key'
  | 'unsupported-value'
  | 'invalid-format';

/**
 * Refuses connection settings that cannot be represented without loss.
 * Messages omit values and connection strings to keep credentials private.
 *
 * @example
 * ```ts
 * import { PostgresConnectionStringError } from '@netscript/database/connection-strings/postgres';
 * const error = new PostgresConnectionStringError('unsupported-key', 'root certificate');
 * console.log(error.reason, error.key);
 * ```
 */
class PostgresConnectionStringError extends Error {
  /** Machine-readable refusal reason. */
  readonly reason: PostgresConnectionStringErrorReason;
  /** Lowercase option key; duplicates identify the canonical option, not its alias. */
  readonly key?: string;

  /** Construct a refusal without including the connection string or option value. */
  constructor(reason: PostgresConnectionStringErrorReason, key?: string) {
    super(`Cannot normalize PostgreSQL connection string: ${reason}.`);
    this.name = 'PostgresConnectionStringError';
    this.reason = reason;
    this.key = key;
  }
}

// Source: packages/database/adapters/postgres-connection-string.ts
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

/**
 * Normalize PostgreSQL URIs or Npgsql key=value settings without dropping options.
 *
 * URIs pass through byte-for-byte. ADO.NET keys are case-insensitive; single/double
 * quoted values support delimiters and doubled quote escapes. Missing fields use
 * localhost:5432, database/user postgres and an empty password. Absent SSL Mode
 * leaves driver defaults; explicit modes preserve the requested TLS policy.
 * Repeated keys (including aliases and identical values) are refused before
 * overwriting an option. VerifyCA/VerifyFull and verify-ca/verify-full are accepted
 * case-insensitively; decimal ports are emitted without leading zeros.
 *
 * @param connectionString - PostgreSQL URI or semicolon-separated Npgsql settings.
 * @returns A PostgreSQL URI with encoded credentials and database name.
 * @throws {PostgresConnectionStringError} For duplicate or unknown keys,
 * unrepresentable values, certificate settings, SSL Mode=Allow, or malformed syntax.
 * @example
 * ```ts
 * import { normalizePostgresConnectionString } from '@netscript/database/connection-strings/postgres';
 * const url = normalizePostgresConnectionString(
 *   'Host=localhost;Username=app;Password=secret;Database=app;SSL Mode=VerifyFull',
 * );
 * console.log(url); // postgres://app:secret@localhost:5432/app?sslmode=verify-full
 * ```
 */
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
