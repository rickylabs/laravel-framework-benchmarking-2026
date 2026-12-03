import postgres from '@prisma/orm-postgres/runtime';
import type { PostgresClient } from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './contract.d.ts';
import contractJson from './contract.json' with { type: 'json' };

export const contract: Contract = contractFromJson<Contract>(contractJson);

export function createClient(url: string): PostgresClient<Contract> {
  return postgres({ contract, url });
}

export async function getPostWithAuthor(
  db: PostgresClient<Contract>,
  id: number,
): Promise<{ readonly id: number; readonly title: string; readonly author: { readonly username: string } } | null> {
  const row = await db.orm.public.Post.where({ id }).include('author').first();
  if (!row) return null;
  return { id: row.id, title: row.title, author: { username: row.author.username } };
}
