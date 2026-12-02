/**
 * MySQL database module.
 *
 * @module
 */

import { enablePrismaTracing } from '@netscript/database/tracing';
import {
  PrismaMySql,
  type PrismaMySqlConnectedAdapter,
  type PrismaMySqlIsolationLevel,
  type PrismaMySqlQuery,
  type PrismaMySqlResultSet,
  type PrismaMySqlTransactionAdapter,
} from '@netscript/prisma-adapter-mysql';
import { PrismaClient as MysqlClient } from './schema/.generated/client.server.ts';

if (Deno.env.get('OTEL_DENO') === 'true') {
  enablePrismaTracing();
}

const PRISMA_COLUMN_TYPE_JSON = 11 as PrismaMySqlResultSet['columnTypes'][number];

function normalizeMysqlJsonResultSet(rs: PrismaMySqlResultSet): PrismaMySqlResultSet {
  const colTypes = [...rs.columnTypes];
  const rows = rs.rows.map((row) =>
    row.map((cell, colIdx) => {
      if (
        cell !== null &&
        typeof cell === 'object' &&
        !(cell instanceof Uint8Array) &&
        !(cell instanceof Date)
      ) {
        colTypes[colIdx] = PRISMA_COLUMN_TYPE_JSON;
        return JSON.stringify(cell);
      }
      return cell;
    })
  );
  return {
    ...rs,
    columnTypes: colTypes,
    rows,
  };
}

function wrapMysqlTx(tx: PrismaMySqlTransactionAdapter): PrismaMySqlTransactionAdapter {
  return {
    provider: tx.provider,
    adapterName: tx.adapterName,
    options: tx.options,
    async queryRaw(query: PrismaMySqlQuery): Promise<PrismaMySqlResultSet> {
      return normalizeMysqlJsonResultSet(await tx.queryRaw(query));
    },
    executeRaw(query: PrismaMySqlQuery): Promise<number> {
      return tx.executeRaw(query);
    },
    commit(): Promise<void> {
      return tx.commit();
    },
    rollback(): Promise<void> {
      return tx.rollback();
    },
  };
}

function patchMysqlTransactionControl(conn: PrismaMySqlConnectedAdapter): void {
  const driver = conn.underlyingDriver() as {
    useConnection?: <T>(
      fn: (c: {
        query(sql: string, values?: readonly unknown[]): Promise<unknown>;
        execute(sql: string, values?: readonly unknown[]): Promise<unknown>;
      }) => Promise<T>,
    ) => Promise<T>;
  } | null;
  if (!driver || typeof driver.useConnection !== 'function') return;

  const origUseConnection = driver.useConnection.bind(driver);
  driver.useConnection = (fn) =>
    origUseConnection((txConn) => {
      const origExec = txConn.execute.bind(txConn);
      return fn({
        query: txConn.query.bind(txConn),
        async execute(sql: string, values?: readonly unknown[]) {
          const upper = sql.trimStart().toUpperCase();
          if (
            upper.startsWith('BEGIN') ||
            upper.startsWith('START TRANSACTION') ||
            upper.startsWith('COMMIT') ||
            upper.startsWith('ROLLBACK') ||
            upper.startsWith('SET TRANSACTION') ||
            upper.startsWith('SAVEPOINT') ||
            upper.startsWith('RELEASE SAVEPOINT')
          ) {
            await txConn.query(sql, values);
            return { affectedRows: 0 };
          }
          return await origExec(sql, values);
        },
      });
    });
}

function wrapMysqlAdapterFactory(inner: PrismaMySql): {
  readonly provider: 'mysql';
  readonly adapterName: string;
  connect(): Promise<PrismaMySqlConnectedAdapter>;
} {
  return {
    provider: inner.provider,
    adapterName: inner.adapterName,
    async connect(): Promise<PrismaMySqlConnectedAdapter> {
      const conn = await inner.connect();
      patchMysqlTransactionControl(conn);
      return {
        provider: conn.provider,
        adapterName: conn.adapterName,
        async queryRaw(query: PrismaMySqlQuery): Promise<PrismaMySqlResultSet> {
          return normalizeMysqlJsonResultSet(await conn.queryRaw(query));
        },
        executeRaw(query: PrismaMySqlQuery): Promise<number> {
          return conn.executeRaw(query);
        },
        executeScript(script: string): Promise<void> {
          return conn.executeScript(script);
        },
        getConnectionInfo() {
          return conn.getConnectionInfo();
        },
        async startTransaction(
          isolationLevel?: PrismaMySqlIsolationLevel,
        ): Promise<PrismaMySqlTransactionAdapter> {
          return wrapMysqlTx(await conn.startTransaction(isolationLevel));
        },
        dispose(): Promise<void> {
          return conn.dispose();
        },
        underlyingDriver(): unknown {
          return conn.underlyingDriver();
        },
      };
    },
  };
}

let client: MysqlClient | null = null;

function getClientSync(): MysqlClient {
  if (!client) {
    const connectionString = resolveConnectionString('MYSQL_URI');
    if (!connectionString) {
      throw new Error('MySQL connection string not found.');
    }
    Deno.env.set('MYSQL_URI', connectionString);
    Deno.env.set('DATABASE_URL', connectionString);
    const url = new URL(connectionString);
    const rawPool = Number(
      Deno.env.get('DB_MAX_CONNECTIONS') ?? Deno.env.get('DB_POOL_SIZE') ?? 20,
    );
    const poolSize = Number.isFinite(rawPool) && rawPool >= 1 && rawPool <= 256
      ? Math.trunc(rawPool)
      : 20;
    const innerAdapter = new PrismaMySql(
      {
        hostname: url.hostname || 'localhost',
        port: url.port ? parseInt(url.port, 10) : 3306,
        db: url.pathname.slice(1) || 'mysql',
        username: decodeURIComponent(url.username) || 'root',
        password: url.password ? decodeURIComponent(url.password) : undefined,
        poolSize,
      },
      { database: url.pathname.slice(1) || 'mysql' },
    );
    client = new MysqlClient({ adapter: wrapMysqlAdapterFactory(innerAdapter) });
  }
  return client;
}

/** Get the MySQL Prisma client. */
export function getMysql(): Promise<MysqlClient> {
  return Promise.resolve(getClientSync());
}

/** Unified database facade for this workspace. */
export const db = {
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

  return normalizeDatabaseUrl(rawValue);
}

function normalizeDatabaseUrl(value: string): string {
  return normalizeMysqlUrl(value.trim());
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
