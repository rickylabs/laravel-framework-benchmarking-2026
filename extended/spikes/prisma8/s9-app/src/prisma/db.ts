import postgres from '@prisma/orm-postgres/runtime';
import type { PostgresClient } from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './contract.d.ts';
import contractJson from './contract.json' with { type: 'json' };

export const contract: Contract = contractFromJson<Contract>(contractJson);

export type S9Prisma8Client = PostgresClient<Contract>;

export function createDb(url: string, max = 20): S9Prisma8Client {
  return postgres({
    contract,
    url,
    poolOptions: {
      max,
      connectionTimeoutMillis: 20_000,
      idleTimeoutMillis: 30_000,
    },
  });
}
