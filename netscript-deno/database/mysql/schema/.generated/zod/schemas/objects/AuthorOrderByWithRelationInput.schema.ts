import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { SortOrderSchema } from '../enums/SortOrder.schema.ts';
import { ChirpOrderByRelationAggregateInputObjectSchema as ChirpOrderByRelationAggregateInputObjectSchema } from './ChirpOrderByRelationAggregateInput.schema.ts';
import { AuthorOrderByRelevanceInputObjectSchema as AuthorOrderByRelevanceInputObjectSchema } from './AuthorOrderByRelevanceInput.schema.ts'

const makeSchema = () => z.object({
  id: SortOrderSchema.optional(),
  username: SortOrderSchema.optional(),
  created_at: SortOrderSchema.optional(),
  updated_at: SortOrderSchema.optional(),
  chirps: z.optional(z.lazy(() => ChirpOrderByRelationAggregateInputObjectSchema)),
  _relevance: z.optional(z.lazy(() => AuthorOrderByRelevanceInputObjectSchema))
}).strict();
export const AuthorOrderByWithRelationInputObjectSchema: z.ZodType<Prisma.AuthorOrderByWithRelationInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorOrderByWithRelationInput>;
export const AuthorOrderByWithRelationInputObjectZodSchema = makeSchema();
