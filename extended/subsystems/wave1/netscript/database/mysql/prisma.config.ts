/**
 * Prisma configuration for MySQL.
 *
 * @module
 */

//import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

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


// The fallback is a thunk: Prisma's env() throws for an unset variable, so it
// must only run when neither the engine-specific URI nor DATABASE_URL is set.
const databaseUrl = resolveDatabaseUrl(
  'MYSQL_URI',
  () => env('DATABASE_URL'),
);

export default defineConfig({
  schema: 'schema',
  migrations: {
    path: 'migrations',
  },
  datasource: {
    url: databaseUrl,
  },
});

function resolveDatabaseUrl(
  envKey: string,
  fallback: () => string,
): string {
  const rawValue = Deno.env.get(envKey) ?? Deno.env.get('DATABASE_URL') ?? fallback();
  return normalizeDatabaseUrl(rawValue);
}
