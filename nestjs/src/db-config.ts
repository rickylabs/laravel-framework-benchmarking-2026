import type { DataSourceOptions } from "typeorm";
import { Author } from "./entities/author.entity";
import { Chirp } from "./entities/chirp.entity";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getTypeOrmOptions(): DataSourceOptions {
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
      type: "mysql",
      host: parsed.hostname || "127.0.0.1",
      port: parsed.port ? Number(parsed.port) : 3306,
      username: decodeURIComponent(parsed.username || "root"),
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname.replace(/^\//, "") || "chirper",
      entities: [Author, Chirp],
      synchronize: false,
      logging: false,
      timezone: "Z",
      extra: {
        connectionLimit,
        waitForConnections: true,
        allowPublicKeyRetrieval,
      },
    };
  }

  return {
    type: "mysql",
    host: process.env.DB_HOST || "127.0.0.1",
    port: parsePositiveInt(process.env.DB_PORT, 3306),
    username: process.env.DB_USERNAME || process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || undefined,
    database: process.env.DB_DATABASE || process.env.DB_NAME || "chirper",
    entities: [Author, Chirp],
    synchronize: false,
    logging: false,
    timezone: "Z",
    extra: {
      connectionLimit,
      waitForConnections: true,
      allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false",
    },
  };
}
