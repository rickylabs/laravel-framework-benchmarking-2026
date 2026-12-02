/**
 * Structural database contracts shared across MySQL and PostgreSQL adapters.
 *
 * @module
 */

/** Database backend provider supported by Chirper. */
export type ChirperDbProvider = 'mysql' | 'postgres';

/** Relation loading strategy supported by Prisma with relationJoins enabled. */
export type ChirperRelationLoadStrategy = 'join' | 'query';

/** Author row returned by Prisma. */
export interface AuthorRow {
  readonly id: number;
  readonly username: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

/** Chirp row joined with its author returned by Prisma. */
export interface ChirpWithAuthorRow {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly author: AuthorRow;
}

/** Seed-capable structural Prisma client surface shared by MySQL and PostgreSQL. */
export interface ChirperSeedClient {
  readonly author: {
    createMany(args: {
      data: {
        id: number;
        username: string;
        created_at: Date;
        updated_at: Date;
      }[];
      skipDuplicates?: boolean;
    }): Promise<{ count: number }>;
    count(): Promise<number>;
  };
  readonly chirp: {
    createMany(args: {
      data: {
        id: number;
        text: string;
        author_id: number;
        created_at: Date;
        updated_at: Date;
      }[];
      skipDuplicates?: boolean;
    }): Promise<{ count: number }>;
    count(): Promise<number>;
  };
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/** Query-capable structural Prisma client surface used by the Chirper service. */
export interface ChirperDbClient extends ChirperSeedClient {
  readonly chirp: ChirperSeedClient['chirp'] & {
    findMany(args: {
      take: number;
      skip: number;
      orderBy: { id: 'desc' | 'asc' };
      include: { author: true };
      relationLoadStrategy?: ChirperRelationLoadStrategy;
    }): Promise<ChirpWithAuthorRow[]>;
    findUnique(args: {
      where: { id: number };
      include: { author: true };
      relationLoadStrategy?: ChirperRelationLoadStrategy;
    }): Promise<ChirpWithAuthorRow | null>;
    create(args: {
      data: {
        text: string;
        author_id: number;
      };
      include: { author: true };
    }): Promise<ChirpWithAuthorRow>;
  };
  readonly author: ChirperSeedClient['author'] & {
    findUnique(args: {
      where: { id: number };
    }): Promise<AuthorRow | null>;
  };
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  $queryRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
}

/** Unified database handle exposed to services and scripts. */
export interface ChirperDatabaseHandle {
  readonly provider: ChirperDbProvider;
  readonly client: ChirperDbClient;
  getClient(): Promise<ChirperDbClient>;
  disconnect(): Promise<void>;
  healthCheck(): Promise<Record<string, boolean>>;
}

/** Narrow a provider-specific db facade into a shared ChirperDatabaseHandle. */
export function toDatabaseHandle<TClient extends ChirperDbClient>(source: {
  readonly provider: ChirperDbProvider;
  readonly client: TClient;
  getClient(): Promise<TClient>;
  disconnect(): Promise<void>;
  healthCheck(): Promise<Record<string, boolean>>;
}): ChirperDatabaseHandle {
  return {
    provider: source.provider,
    client: source.client,
    getClient: () => source.getClient(),
    disconnect: () => source.disconnect(),
    healthCheck: () => source.healthCheck(),
  };
}

/** Parse DB_MAX_CONNECTIONS safely with a bounded positive integer fallback. */
export function parsePoolSize(raw: string | undefined, fallback = 20): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}
