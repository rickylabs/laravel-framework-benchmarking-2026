import postgres from '@prisma/orm-postgres/runtime';
import type { PostgresClient } from '@prisma/orm-postgres/runtime';
import { contract } from './contract.ts';

export type DirectContract = typeof contract;

export function createDirectDb(url: string, max = 20): PostgresClient<DirectContract> {
  return postgres({
    contract,
    url,
    poolOptions: { max },
  });
}
