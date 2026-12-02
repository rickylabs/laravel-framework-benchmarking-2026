import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { SortOrderSchema } from '../enums/SortOrder.schema.ts';
import { AuthorOrderByWithRelationInputObjectSchema as AuthorOrderByWithRelationInputObjectSchema } from './AuthorOrderByWithRelationInput.schema.ts'

const makeSchema = () => z.object({
  id: SortOrderSchema.optional(),
  text: SortOrderSchema.optional(),
  author_id: SortOrderSchema.optional(),
  created_at: SortOrderSchema.optional(),
  updated_at: SortOrderSchema.optional(),
  author: z.optional(z.lazy(() => AuthorOrderByWithRelationInputObjectSchema))
}).strict();
export const ChirpOrderByWithRelationInputObjectSchema: z.ZodType<Prisma.ChirpOrderByWithRelationInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpOrderByWithRelationInput>;
export const ChirpOrderByWithRelationInputObjectZodSchema = makeSchema();
