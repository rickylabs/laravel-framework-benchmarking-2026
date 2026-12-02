import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { SortOrderSchema } from '../enums/SortOrder.schema.ts';
import { AuthorOrderByWithRelationInputObjectSchema as AuthorOrderByWithRelationInputObjectSchema } from './AuthorOrderByWithRelationInput.schema.ts';
import { ChirpOrderByRelevanceInputObjectSchema as ChirpOrderByRelevanceInputObjectSchema } from './ChirpOrderByRelevanceInput.schema.ts'

const makeSchema = () => z.object({
  id: SortOrderSchema.optional(),
  text: SortOrderSchema.optional(),
  author_id: SortOrderSchema.optional(),
  created_at: SortOrderSchema.optional(),
  updated_at: SortOrderSchema.optional(),
  author: z.optional(z.lazy(() => AuthorOrderByWithRelationInputObjectSchema)),
  _relevance: z.optional(z.lazy(() => ChirpOrderByRelevanceInputObjectSchema))
}).strict();
export const ChirpOrderByWithRelationInputObjectSchema: z.ZodType<Prisma.ChirpOrderByWithRelationInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpOrderByWithRelationInput>;
export const ChirpOrderByWithRelationInputObjectZodSchema = makeSchema();
