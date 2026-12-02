import type { DataSourceOptions } from "typeorm";
import { Author } from "./entities/author.entity";
import { Chirp } from "./entities/chirp.entity";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export type Wave1DbEngine = "postgres" | "mysql";

export function resolveDbEngine(): Wave1DbEngine {
  const envEngine = (process.env.DB_ENGINE || "").toLowerCase().trim();
  if (envEngine === "postgres" || envEngine === "postgresql" || envEngine === "pg") {
    return "postgres";
  }
  if (envEngine === "mysql") {
    return "mysql";
  }
  const url = (process.env.DATABASE_URL || "").toLowerCase();
  if (url.startsWith("postgres")) {
    return "postgres";
  }
  return "mysql";
}

export function getS9TypeOrmOptions(): DataSourceOptions {
  const engine = resolveDbEngine();
  const poolSize = parsePositiveInt(
    process.env.DB_POOL_SIZE ?? process.env.DB_MAX_CONNECTIONS,
    25,
  );
  const databaseUrl = process.env.DATABASE_URL;

  if (engine === "postgres") {
    if (databaseUrl) {
      const parsed = new URL(databaseUrl);
      return {
        type: "postgres",
        host: parsed.hostname || "db",
        port: parsed.port ? Number(parsed.port) : 5432,
        username: decodeURIComponent(parsed.username || "postgres"),
        password: parsed.password ? decodeURIComponent(parsed.password) : "postgres",
        database: parsed.pathname.replace(/^\//, "") || "chirper",
        entities: [Author, Chirp],
        synchronize: false,
        logging: false,
        extra: {
          max: poolSize,
        },
      };
    }

    return {
      type: "postgres",
      host: process.env.DB_HOST || "db",
      port: parsePositiveInt(process.env.DB_PORT, 5432),
      username: process.env.DB_USERNAME || process.env.DB_USER || "postgres",
      password: process.env.DB_PASSWORD || "postgres",
      database: process.env.DB_DATABASE || process.env.DB_NAME || "chirper",
      entities: [Author, Chirp],
      synchronize: false,
      logging: false,
      extra: {
        max: poolSize,
      },
    };
  }

  if (databaseUrl) {
    const parsed = new URL(databaseUrl);
    const allowPublicKeyRetrievalParam = parsed.searchParams.get("allowPublicKeyRetrieval");
    const allowPublicKeyRetrieval =
      allowPublicKeyRetrievalParam !== null
        ? allowPublicKeyRetrievalParam !== "false" && allowPublicKeyRetrievalParam !== "0"
        : process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false";

    return {
      type: "mysql",
      host: parsed.hostname || "db",
      port: parsed.port ? Number(parsed.port) : 3306,
      username: decodeURIComponent(parsed.username || "root"),
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname.replace(/^\//, "") || "chirper",
      entities: [Author, Chirp],
      synchronize: false,
      logging: false,
      timezone: "Z",
      extra: {
        connectionLimit: poolSize,
        waitForConnections: true,
        allowPublicKeyRetrieval,
      },
    };
  }

  return {
    type: "mysql",
    host: process.env.DB_HOST || "db",
    port: parsePositiveInt(process.env.DB_PORT, 3306),
    username: process.env.DB_USERNAME || process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "root",
    database: process.env.DB_DATABASE || process.env.DB_NAME || "chirper",
    entities: [Author, Chirp],
    synchronize: false,
    logging: false,
    timezone: "Z",
    extra: {
      connectionLimit: poolSize,
      waitForConnections: true,
      allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== "false",
    },
  };
}
