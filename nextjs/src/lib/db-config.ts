import type { PoolConfig } from "mariadb";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getMariaDbPoolConfig(): { poolConfig: PoolConfig; database: string } {
  const connectionLimit = parsePositiveInt(process.env.DB_MAX_CONNECTIONS, 20);
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl) {
    const parsed = new URL(databaseUrl);
    const database = parsed.pathname.replace(/^\//, "") || "chirper";
    const allowPublicKeyRetrievalParam = parsed.searchParams.get("allowPublicKeyRetrieval");
    const allowPublicKeyRetrieval =
      allowPublicKeyRetrievalParam !== null
        ? allowPublicKeyRetrievalParam !== "false" && allowPublicKeyRetrievalParam !== "0"
        : process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false";

    return {
      database,
      poolConfig: {
        host: parsed.hostname || "127.0.0.1",
        port: parsed.port ? Number(parsed.port) : 3306,
        user: decodeURIComponent(parsed.username || "root"),
        password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
        database,
        connectionLimit,
        allowPublicKeyRetrieval,
        timezone: "Z",
      },
    };
  }

  const database = process.env.DB_DATABASE || process.env.DB_NAME || "chirper";
  return {
    database,
    poolConfig: {
      host: process.env.DB_HOST || "127.0.0.1",
      port: parsePositiveInt(process.env.DB_PORT, 3306),
      user: process.env.DB_USERNAME || process.env.DB_USER || "root",
      password: process.env.DB_PASSWORD || undefined,
      database,
      connectionLimit,
      allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false",
      timezone: "Z",
    },
  };
}
