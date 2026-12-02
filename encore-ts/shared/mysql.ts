import mysql from "mysql2/promise";

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getMySqlConfig(): mysql.PoolOptions {
  const connectionLimit = parsePositiveInt(process.env.DB_MAX_CONNECTIONS, 20);
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl) {
    const parsed = new URL(databaseUrl);
    const allowPublicKeyRetrievalParam = parsed.searchParams.get("allowPublicKeyRetrieval");
    const allowPublicKeyRetrieval =
      allowPublicKeyRetrievalParam !== null
        ? allowPublicKeyRetrievalParam !== "false" && allowPublicKeyRetrievalParam !== "0"
        : process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false";

    return {
      host: parsed.hostname || "127.0.0.1",
      port: parsed.port ? Number(parsed.port) : 3306,
      user: decodeURIComponent(parsed.username || "root"),
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname.replace(/^\//, "") || "chirper",
      connectionLimit,
      waitForConnections: true,
      allowPublicKeyRetrieval,
      timezone: "Z",
    };
  }

  return {
    host: process.env.DB_HOST || "127.0.0.1",
    port: parsePositiveInt(process.env.DB_PORT, 3306),
    user: process.env.DB_USERNAME || "root",
    password: process.env.DB_PASSWORD || undefined,
    database: process.env.DB_DATABASE || "chirper",
    connectionLimit,
    waitForConnections: true,
    allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false",
    timezone: "Z",
  };
}

export function createMySqlPool(): mysql.Pool {
  return mysql.createPool(getMySqlConfig());
}

export function toIsoTimestamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
    const date = new Date(normalized);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
    return value;
  }
  return new Date(0).toISOString();
}
