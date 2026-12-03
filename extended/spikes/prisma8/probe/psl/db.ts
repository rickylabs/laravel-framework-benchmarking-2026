import postgres from '@prisma/orm-postgres/runtime';
import type { PostgresClient } from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './contract.d.ts';
import contractJson from './contract.json' with { type: 'json' };

export const contract: Contract = contractFromJson<Contract>(contractJson);

export function createDb(url: string, max = 20): PostgresClient<Contract> {
  return postgres({
    contract,
    url,
    poolOptions: { max },
  });
}
