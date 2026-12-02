/**
 * Prisma 7 PostgreSQL 18 client configured with `@prisma/adapter-pg`.
 *
 * @module
 */

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../prisma/.generated/client.server.ts';

export type EnterprisePrismaClient = PrismaClient;

export function createEnterprisePrisma(
  connectionString: string,
  maxConnections: number,
): PrismaClient {
  const adapter = new PrismaPg({
    connectionString,
    max: maxConnections,
  });
  return new PrismaClient({ adapter });
}
