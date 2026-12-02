import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { ChirpOrderByRelevanceFieldEnumSchema } from '../enums/ChirpOrderByRelevanceFieldEnum.schema.ts';
import { SortOrderSchema } from '../enums/SortOrder.schema.ts'

const makeSchema = () => z.object({
  fields: z.union([ChirpOrderByRelevanceFieldEnumSchema, ChirpOrderByRelevanceFieldEnumSchema.array()]),
  sort: SortOrderSchema,
  search: z.string()
}).strict();
export const ChirpOrderByRelevanceInputObjectSchema: z.ZodType<Prisma.ChirpOrderByRelevanceInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpOrderByRelevanceInput>;
export const ChirpOrderByRelevanceInputObjectZodSchema = makeSchema();
