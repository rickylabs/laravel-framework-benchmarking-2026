/**
 * MySQL database module wired with @netscript/database/adapters/mysql and
 * @netscript/prisma-adapter-mysql.
 *
 * @module
 */

import {
  getMysqlConfigFromEnv,
  type MysqlAdapterConfig,
  parseMysqlConnectionString,
} from '@netscript/database/adapters/mysql';
import { enablePrismaTracing } from '@netscript/database/tracing';
import { PrismaMySql } from '@netscript/prisma-adapter-mysql';
import { parsePoolSize } from '../shared/types.ts';
import { PrismaClient as MysqlClient } from './schema/.generated/client.server.ts';

if (Deno.env.get('OTEL_DENO') === 'true') {
  enablePrismaTracing();
}

let client: MysqlClient | null = null;

function resolveMysqlAdapterConfig(poolSize: number): MysqlAdapterConfig {
  const connectionString = resolveConnectionString('MYSQL_URI');
  if (connectionString) {
    Deno.env.set('MYSQL_URI', connectionString);
    Deno.env.set('DATABASE_URL', connectionString);
    const parsed = parseMysqlConnectionString(connectionString);
    return {
      ...parsed,
      poolSize: parsed.poolSize ?? poolSize,
    };
  }

  const structured = getMysqlConfigFromEnv();
  if (!structured) {
    throw new Error('MySQL connection string or MYSQL_HOST/MYSQL_DATABASE/MYSQL_USER not found.');
  }

  return {
    ...structured,
    poolSize: structured.poolSize ?? poolSize,
  };
}

function getClientSync(): MysqlClient {
  if (!client) {
    const poolSize = parsePoolSize(Deno.env.get('DB_MAX_CONNECTIONS'), 20);
    const config = resolveMysqlAdapterConfig(poolSize);
    const adapter = new PrismaMySql(config, { database: config.db });
    client = new MysqlClient({ adapter });
  }
  return client;
}

/** Get the MySQL Prisma client. */
export function getMysql(): Promise<MysqlClient> {
  return Promise.resolve(getClientSync());
}

/** Unified MySQL database facade for this workspace. */
export const db = {
  provider: 'mysql' as const,

  get mysql(): MysqlClient {
    return getClientSync();
  },

  get client(): MysqlClient {
    return getClientSync();
  },

  getClient(): Promise<MysqlClient> {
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
      return { mysql: true };
    } catch {
      return { mysql: false };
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

  return normalizeMysqlUrl(rawValue.trim());
}

function normalizeMysqlUrl(value: string): string {
  if (/^mysql:\/\//i.test(value)) {
    return value;
  }

  const parts = parseConnectionParts(value);
  const username = encodeURIComponent(
    readConnectionPart(parts, ['user', 'user id', 'uid'], 'root'),
  );
  const password = encodeURIComponent(readConnectionPart(parts, ['password', 'pwd'], ''));
  const host = readConnectionPart(parts, ['server', 'host'], 'localhost');
  const port = readConnectionPart(parts, ['port'], '3306');
  const database = readConnectionPart(parts, ['database'], 'mysql');
  return `mysql://${username}:${password}@${host}:${port}/${database}`;
}

function parseConnectionParts(value: string): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const segment of value.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex < 0) continue;
    parts[trimmed.slice(0, separatorIndex).trim().toLowerCase()] = trimmed
      .slice(separatorIndex + 1)
      .trim();
  }
  return parts;
}

function readConnectionPart(
  parts: Record<string, string>,
  keys: readonly string[],
  fallback: string,
): string {
  for (const key of keys) {
    const value = parts[key];
    if (value) return value;
  }
  return fallback;
}

export * from './schema/.generated/client.server.ts';

/** Database client map for typed service contexts. */
export type DB = {
  readonly mysql: MysqlClient;
  readonly client: MysqlClient;
};

export { MysqlClient };
export default db;
