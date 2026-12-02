import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { AuthorOrderByRelevanceFieldEnumSchema } from '../enums/AuthorOrderByRelevanceFieldEnum.schema.ts';
import { SortOrderSchema } from '../enums/SortOrder.schema.ts'

const makeSchema = () => z.object({
  fields: z.union([AuthorOrderByRelevanceFieldEnumSchema, AuthorOrderByRelevanceFieldEnumSchema.array()]),
  sort: SortOrderSchema,
  search: z.string()
}).strict();
export const AuthorOrderByRelevanceInputObjectSchema: z.ZodType<Prisma.AuthorOrderByRelevanceInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorOrderByRelevanceInput>;
export const AuthorOrderByRelevanceInputObjectZodSchema = makeSchema();
